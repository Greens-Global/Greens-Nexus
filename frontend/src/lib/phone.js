// One way to read a phone number (Neil, 12/29/2026: "standardize telephone
// numbers everywhere"). Numbers are stored however they were typed -
// "5551234567", "+19494003330", "+91 9876543210" - and shown and typed in
// the one form the phone box keeps: "+1 (555) 123-4567", "+91 98765 43210".
// Showing a number never changes what is stored; a number is rewritten only
// when someone types in its box (components/PhoneField.jsx).
import { COUNTRY_CODES, splitPhone, joinPhone } from './countryCodes';

// The number after its country code, grouped as it is typed. Countries
// without a grouping here keep plain digits.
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

// 'IN' -> '+91'. '' for a country this list does not carry, or none.
export function dialOfCountry(iso) {
  const code = String(iso || '').trim().toUpperCase();
  return (code && COUNTRY_CODES.find(c => c.iso === code)?.dial) || '';
}

const digitsOf = (raw) => String(raw ?? '').replace(/\D/g, '');

// How a stored number opens in the phone box: its own country code when it
// carries one ("+..."), else the country given (the person's), else +1. Bare
// eleven digits that start with 1 are a US number written with its 1.
export function phoneParts(value, country = '') {
  const t = String(value ?? '').trim();
  if (t.startsWith('+')) return splitPhone(t);
  const d = digitsOf(t);
  if (d.length === 11 && d[0] === '1' && !/[a-z]/i.test(t)) return { dial: '+1', rest: d.slice(1) };
  return { dial: dialOfCountry(country) || '+1', rest: t };
}

// Codes with a standard grouping, and how many digits it takes.
const GROUPED = { '+1': 10, '+91': 10 };

/** A stored number as it is shown. With a "+" it is its code and number, in
 *  the standard grouping for +1 and +91 and as "+44 2079460000" for the rest.
 *  Ten bare digits take the person's country when it is India (`country`
 *  'IN'), else +1; eleven that start with 1 are +1. Anything else - an
 *  extension, letters, too few or too many digits, a code this list does not
 *  carry - comes back exactly as stored: a number we do not understand is
 *  never mangled. Empty stays ''. */
export function formatPhone(value, country = '') {
  const stored = value == null ? '' : String(value);
  const t = stored.trim();
  if (!t) return '';
  // Digits and the marks people group them with, nothing else.
  if (!/^\+?[\d\s().-]+$/.test(t)) return stored;
  const digits = digitsOf(t);
  let dial; let rest;
  if (t.startsWith('+')) {
    ({ dial, rest } = splitPhone(`+${digits}`));
    if (rest.startsWith('+')) return stored;   // no code matched
  } else if (digits.length === 10) {
    // "951-633-4334" on an India record is written the US way: whose number it
    // is stays in doubt, so it is shown as typed (phone_tidy.py leaves it too).
    if (String(country || '').trim().toUpperCase() === 'IN' && /^\(?\d{3}\)?[\s.-]*\d{3}[\s.-]+\d{4}$/.test(t)) return stored;
    dial = String(country || '').trim().toUpperCase() === 'IN' ? '+91' : '+1';
    rest = digits;
  } else if (digits.length === 11 && digits[0] === '1') {
    dial = '+1';
    rest = digits.slice(1);
  } else return stored;
  if (GROUPED[dial]) return rest.length === GROUPED[dial] ? `${dial} ${formatPhoneRest(dial, rest)}` : stored;
  return rest ? `${dial} ${rest}` : stored;
}

// A country code still being typed: "+", "+9", "+91". No number yet.
export const isPhoneCode = (text) => /^\+\d{0,3}$/.test(String(text ?? '').trim());

// A zone that says India; '' for the rest. For a number typed by someone the
// record gives no country for (a signer, a guest on a public page): where
// they are.
export const countryOfZone = (zone) => (/Kolkata|Calcutta/.test(String(zone || '')) ? 'IN' : '');

/** What ONE box holds after a keystroke (Nexus Sign's phone fields, and the
 *  single phone box of a table cell or an inline row): the standard form as
 *  far as the digits go. "+91..." and "+1..." take the code typed; digits
 *  with no "+" take `country` - India's code for 'IN', +1 for anything else.
 *  Letters ("N/A", an extension) and a "+" with no code this list carries
 *  are left as typed. */
export function maskPhone(text, country = '') {
  const raw = String(text ?? '');
  const t = raw.trim();
  if (/[a-z]/i.test(t)) return raw;
  if (isPhoneCode(t)) return t;          // still typing the country code
  if (t.startsWith('+')) {
    // Split as typed, not from the digits run together: with its code
    // deleted "+ (555) 123" is not Brazil's +55.
    const { dial, rest } = splitPhone(t);
    if (rest.startsWith('+')) return raw;   // no code matched: the code can be retyped
    return joinPhone(dial, formatPhoneRest(dial, dial === '+1' ? digitsOf(rest).replace(/^1/, '') : rest));
  }
  const d = digitsOf(t);
  return String(country || '').trim().toUpperCase() === 'IN'
    ? joinPhone('+91', formatPhoneRest('+91', d.length > 10 ? d.replace(/^91/, '') : d))
    : joinPhone('+1', formatPhoneRest('+1', d.replace(/^1(?=\d)/, '')));
}

// "tel:+19494003330" for a number that is understood (its code and digits);
// a number that is not keeps the digits it has, as the links always did.
export function telHref(value, country = '') {
  return `tel:${formatPhone(value, country).replace(/[^+\d]/g, '')}`;
}

// The country a person's own profile (GET /myhr/profile) gives their numbers:
// the record's, else the zone they keep - a profile that carries no country
// still says India by its clock.
export const profileCountry = (profile) => profile?.workCountry || profile?.country
  || countryOfZone(profile?.timeZone || profile?.detectedTimeZone);
