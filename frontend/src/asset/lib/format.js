// Core formatting/parsing helpers used throughout the app.
import { formatDate as usFormatDate } from '../../lib/datetime';
import { formatPhone } from '../../lib/phone';

/** The first number in a value ("$1,234.56", "12%", "145,000 SF, plus 30,689 SF of parking")
 *  as a plain float; 0 when there is none. Never every digit run together. */
export function toNumber(v) {
  const n = parseFloat((/\d[\d,]*(?:\.\d+)?|\.\d+/.exec(String(v ?? '')) || [''])[0].replace(/,/g, ''));
  return isNaN(n) ? 0 : n;
}

/** Acres equivalent of a Lot Size value, honoring its paired unit field. `unit === 'SF'`
 *  converts via 43,560 sqft/acre; anything else (including unset, for pre-existing data
 *  entered before the unit picker existed) is treated as already-acres. */
export function acresOf(value, unit) {
  const n = toNumber(value);
  return /^sf$/i.test(String(unit || '').trim()) ? n / 43560 : n;
}

/** Thousands-separated number, or an em dash if empty/zero. */
export function formatNumber(v) {
  const n = toNumber(v);
  return n ? n.toLocaleString() : '-';
}

/** Currency, or an em dash if empty/zero. */
export function formatMoney(v) {
  const n = toNumber(v);
  return n ? '$' + n.toLocaleString() : '-';
}

/** US MM/DD/YYYY date, or an em dash if empty and the raw value if unparseable.
 *  Accepts "YYYY-MM-DD" or full ISO. Delegates to the canonical US formatter. */
export function formatDate(v) {
  if (!v) return '-';
  if (/^\d{5,}-/.test(String(v))) return String(v);   // a mistyped year ("20004-10-20") is shown as typed
  return usFormatDate(String(v).slice(0, 10), String(v));
}

/** Days from today until `v` (negative = in the past). null if empty/invalid.
 *  Both ends are LOCAL calendar days: `new Date('YYYY-MM-DD')` is UTC midnight,
 *  which made a date due yesterday read "Due Today" until 5 PM Pacific. */
export function daysUntil(v) {
  if (!v) return null;
  const str = String(v).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
  const us = iso ? null : /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);   // an imported MM/DD/YYYY
  if (!iso && !us) return null;
  const target = iso ? new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) : new Date(Number(us[3]), Number(us[1]) - 1, Number(us[2]));
  if (isNaN(target)) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target - today) / 864e5);
}

/** Format a value according to a PT-style field `type` (money/date/pct/num), else pass through. */
export function formatFieldValue(v, type) {
  if (v == null || String(v).trim() === '') return '';
  if ((type === 'money' || type === 'num') && /^[$\s]*0+(\.0+)?$/.test(String(v))) return type === 'money' ? '$0' : '0';   // a typed zero is an answer
  // An amount typed with words, a percent or another currency ("₹2,247,114", "$46,453.16 (2023
  // tax year)") is shown as typed - never turned into a dollar figure it is not.
  if ((type === 'money' || type === 'num') && /[a-z%₹€£]/i.test(String(v))) return String(v).trim();
  if (type === 'money') return formatMoney(v);
  if (type === 'date') return formatDate(v);
  if (type === 'pct') { const s = String(v).trim(); return /%/.test(s) ? s : s + '%'; }
  if (type === 'num') return formatNumber(v);
  if (type === 'phone') return formatPhone(v);   // shown the one way; the stored value is not touched (Neil, 12/29/2026)
  return v;
}

/** Random short id, e.g. "x3f9k2p1q". */
export function genId() {
  return 'x' + Math.random().toString(36).slice(2, 9);
}

/**
 * Normalize a field label for matching against a property's free-text snapshot:
 * lowercase, strip any "(...)" parenthetical, collapse whitespace.
 * e.g. "Target Hold (yrs)" -> "target hold"
 */
export function normLabel(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Current user's display name, for activity-log attribution. Set once from the Nexus
 *  session (see lib/session.js useSession) so plain functions like logging.makeLogEntry can
 *  read it without React context. Defaults to 'You' until the session wires it up. */
let _currentUser = 'You';
export function setCurrentUser(name) { _currentUser = name || 'You'; }
export function currentUser() { return _currentUser; }

/**
 * Flatten an asset's free-text snapshot (array of `{ group, fields: [{ label, value }] }`)
 * into a single lowercased-label lookup map, e.g. `{ 'google maps link': '...' }`.
 * Snapshot fields are how record-only data (fields with no top-level `key`, see PT in
 * propertyFields.js) gets read back out - normLabel() keeps lookups tolerant of label
 * punctuation/whitespace drift ("Google Maps Link" vs "google maps link").
 */
export function snapMap(asset) {
  const map = {};
  (asset.snapshot || []).forEach((group) => {
    (group.fields || []).forEach((field) => {
      map[normLabel(field.label)] = field.value;
    });
  });
  return map;
}

/** Read a File/Blob as a full-resolution base64 data URL (used for document/invoice uploads). */
export function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

/**
 * Read an image File as a downscaled JPEG base64 data URL: resizes so the longer edge is at
 * most `maxDim` px (never upscales) and re-encodes at `quality`. Used for asset photos, where
 * keeping stored size small matters - base64 images are what blow out localStorage's ~5MB quota
 * (see the IndexedDB persistence note). Full-res document uploads use fileToDataUrl() instead.
 */
export function resizeImageToDataUrl(file, maxDim = 1000, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('bad image'));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
