// A phone number with its country code, formatted as it is typed (Neil and
// Pranshu, 12/18/2026: "set the phone number to auto format" - a pasted
// "5551234567" was cleanup later). Kept as "+1 (555) 123-4567": the code a
// stranger can dial, the grouping people read. Countries without a grouping
// here keep plain digits.
import { useState, useRef, useLayoutEffect } from 'react';
import { COUNTRY_CODES, joinPhone, splitPhone } from '../lib/countryCodes';
import { formatPhoneRest, phoneParts, dialOfCountry, formatPhone, maskPhone, isPhoneCode } from '../lib/phone';

// The grouping lives in lib/phone.js beside the read side (12/29/2026); it is
// still exported from here for the forms that import it.
export { formatPhoneRest };

// The country box, and the least room "(555) 123-4567" needs beside it
// (measured in the app's font: the digits and the box's own padding).
const CODE_W = 72;
const COMPACT_NUMBER_W = 124;
const CODE_STYLE = { width: CODE_W, flexShrink: 0, paddingRight: 28, whiteSpace: 'nowrap' };
// The number's room was measured at the app's 13px; a form with larger type
// (the public pages' 16px) needs that much more before it shares the line.
const compactNumberW = (fieldStyle) => Math.round(COMPACT_NUMBER_W * Math.max(1, (Number(fieldStyle?.fontSize) || 13) / 13));

// `fieldStyle`: a form with its own control style passes it, so both boxes match the fields beside them.
// `defaultCountry` (an ISO code, 'IN'): the code a number with none of its own
// starts at - the person's country - instead of +1 (Neil, 12/29/2026). A
// number kept as ten bare digits opens with its digits in the box and that
// code picked; opening it changes nothing - only typing or picking a code does.
// `ariaLabel` names the number box where no visible label reaches it by `id`,
// and tells its code box apart from another phone's on the same form.
// The country box says "US" or "IN", never the whole name (Neil, 12/31/2026);
// India is always second on the list. Any other country is named in full in
// the list, so it can be found, and closes to its two letters too.
// `compact`: for a narrow cell (a person's page is three columns): where the
// two boxes do not fit on a line the number drops under the country rather
// than being cut off.
// `placeholder`: a form whose empty box says something ("Defaults to your
// profile phone") keeps its words; without it the box shows the grouping.
// `inputProps`: what a form's own number box carried - `required`, `name`,
// `autoComplete`, `disabled` - goes on the number box.
export default function PhoneField({ id, value, onChange, autoFocus, fieldStyle = null, defaultCountry = '', ariaLabel = '', compact = false, placeholder = '', inputProps = null }) {
  // The code is kept here too: an empty number has nowhere to carry it.
  const [dial, setDial] = useState(() => phoneParts(value, defaultCountry).dial);
  // The country arrived or changed after the box was drawn (a company picked
  // on Add Person): an empty number follows it, a number already there keeps its code.
  const [seenCountry, setSeenCountry] = useState(defaultCountry);
  if (seenCountry !== defaultCountry) {
    setSeenCountry(defaultCountry);
    if (!String(value || '').trim()) setDial(dialOfCountry(defaultCountry) || '+1');
  }
  const rest = phoneParts(value, defaultCountry).rest;
  // The option the closed box shows: the first with this code, as the browser picks it.
  const picked = COUNTRY_CODES.find(c => c.dial === dial);
  const put = (nextDial, raw) => onChange(joinPhone(nextDial, formatPhoneRest(nextDial, raw)));
  return (
    <div style={{ display: 'flex', gap: 8, ...(compact ? { flexWrap: 'wrap' } : null) }}>
      <select className="form-input" value={dial}
        style={{ ...fieldStyle, ...CODE_STYLE }} title={picked ? `${picked.name} (${picked.dial})` : undefined}
        aria-label={ariaLabel ? `${ariaLabel} Country Code` : 'Country Code'} disabled={inputProps?.disabled}
        onChange={e => { setDial(e.target.value); put(e.target.value, rest); }}>
        {COUNTRY_CODES.map(c => <option key={c.iso} value={c.dial}>{c.iso === picked?.iso || c.iso === 'US' || c.iso === 'IN' ? c.iso : `${c.name} (${c.dial})`}</option>)}
      </select>
      <input id={id} className="form-input" style={{ ...fieldStyle, flex: compact ? `1 1 ${compactNumberW(fieldStyle)}px` : 1, minWidth: 0 }} type="tel" inputMode="tel" autoComplete="tel-national"
        {...inputProps} aria-label={ariaLabel || undefined}
        autoFocus={autoFocus} value={formatPhoneRest(dial, rest)} placeholder={placeholder || (dial === '+1' ? '(555) 123-4567' : dial === '+91' ? '98765 43210' : 'Phone number')}
        onChange={e => put(dial, e.target.value)} />
    </div>
  );
}

const digitsIn = (text) => String(text).replace(/\D/g, '');
// Where the caret goes in `text` so that `n` digits stand before it.
const afterDigits = (text, n) => {
  if (n <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (/\d/.test(text[i])) { seen += 1; if (seen === n) return i + 1; }
  }
  return text.length;
};

// The one-box form, for a spot too tight for a country picker - a table cell,
// an inline row (Neil, 12/29/2026). ONE box that groups the number as it is
// typed into the same standard string: "+91..." or "+1..." takes the code
// typed, digits with no "+" take the record's country (`defaultCountry`:
// India's code for 'IN', +1 for anything else). A number already there is
// shown the standard way and opening it changes nothing - only typing does.
// A country code with no number behind it yet ("+91") is kept in the box and
// stored as nothing. `className`, `autoComplete` and any other input prop
// (`maxLength`, `onKeyDown`, `disabled`, `required`) pass through to the box.
export function PhoneBox({ id, value, onChange, autoFocus, fieldStyle = null, defaultCountry = '', ariaLabel = '', placeholder = '', className = 'form-input', autoComplete = 'tel', onBlur, ...rest }) {
  const stored = value == null ? '' : String(value);
  // What is in the box while it is typed in, beside what that sent: once the
  // form holds something else (a reset, another record) the box follows it.
  const [typed, setTyped] = useState(null);
  const shown = typed && typed.sent === stored ? typed.text : formatPhone(stored, defaultCountry);
  const box = useRef(null);
  const caret = useRef(null);
  // Regrouping moves the browser's caret to the end; put it back where the
  // person is typing.
  useLayoutEffect(() => {
    const at = caret.current;
    caret.current = null;
    if (at == null || !box.current || document.activeElement !== box.current) return;
    try { box.current.setSelectionRange(at, at); } catch { /* a box that takes no selection */ }
  });

  const change = (e) => {
    let raw = e.target.value;
    let at = e.target.selectionStart ?? raw.length;
    // A grouping mark was deleted, not a digit - a ")" or a space comes
    // straight back. Take the digit beside it instead, so Backspace never
    // sticks; the country code's own digits are left alone.
    if (raw.length === shown.length - 1 && digitsIn(raw) === digitsIn(shown) && !/[a-z]/i.test(raw)) {
      const forward = e.nativeEvent?.inputType === 'deleteContentForward';
      const codeEnd = shown.startsWith('+') && raw.startsWith('+') ? splitPhone(shown).dial.length : 0;
      let i = forward ? at : at - 1;
      while (i >= 0 && i < raw.length && !/\d/.test(raw[i])) i += forward ? 1 : -1;
      if (i >= codeEnd && i < raw.length) {
        raw = raw.slice(0, i) + raw.slice(i + 1);
        at = i;
      }
    }
    const text = maskPhone(raw, defaultCountry);
    // The caret keeps the digits it had on its left when the code was already
    // typed, and the ones on its right when the code is being added now.
    if (at >= raw.length) caret.current = text.length;
    else if (text === raw) caret.current = at;
    else if (raw.trimStart().startsWith('+')) caret.current = afterDigits(text, digitsIn(raw.slice(0, at)).length);
    else caret.current = afterDigits(text, digitsIn(text).length - digitsIn(raw.slice(at)).length);
    const sent = isPhoneCode(text) ? '' : text;   // a code alone is no number yet
    setTyped({ text, sent });
    if (sent !== stored) onChange(sent);
  };

  return (
    <input {...rest} ref={box} id={id} className={className} style={fieldStyle || undefined} type="tel" inputMode="tel" autoComplete={autoComplete}
      aria-label={ariaLabel || undefined} autoFocus={autoFocus} value={shown}
      placeholder={placeholder || (dialOfCountry(defaultCountry) === '+91' ? '+91 98765 43210' : '(555) 123-4567')}
      onChange={change} onBlur={(e) => { setTyped(null); onBlur?.(e); }} />
  );
}
