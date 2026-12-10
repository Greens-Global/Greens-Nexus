// Underwriting: the small things every screen shares - how a figure is
// written, the type styles, and words for a verdict. Nothing here decides
// anything; the engine (./engine) does.
import { formatDate, formatDateTime } from '../lib/datetime';
import { FS } from '../lib/typeScale';
import { metricDef } from './engine/defaults';
import { fixed, minus } from '../lib/numberText';

export const H2 = { fontSize: FS.section, fontWeight: 700, color: 'var(--ink)', margin: '30px 0 4px', letterSpacing: '-0.01em' };
export const H3 = { fontSize: FS.title, fontWeight: 700, color: 'var(--ink)', margin: '22px 0 6px' };
export const LABEL = { fontSize: FS.label, fontWeight: 600, color: 'var(--ink)', marginBottom: 4, display: 'block' };
export const HINT = { fontSize: FS.label, color: 'var(--muted)', lineHeight: 1.45 };
export const BODY = { fontSize: FS.body, color: 'var(--ink)', lineHeight: 1.5 };
export const HAIR = { borderTop: '1px solid var(--line)' };
export const ERR = { fontSize: FS.body, color: 'hsl(var(--color-red))' };
export const NUMS = { fontVariantNumeric: 'tabular-nums' };

export const TONE = {
  good: 'var(--wk-brand-ink, #15803d)',
  bad: 'hsl(var(--color-red))',
  ink: 'var(--ink)',
  caution: 'var(--uw-caution)',
  muted: 'var(--muted)',
};

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const DASH = '-';

/** $1,234,567 - whole dollars; negatives as -$1,234. */
export function money(v, { compact = false, cents = false } = {}) {
  if (!isNum(v)) return DASH;
  const a = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (compact && a >= 1e6) return `${sign}$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (compact && a >= 1e4) return `${sign}$${Math.round(a / 1e3).toLocaleString('en-US')}K`;
  const t = a.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
  return `${minus(v, t)}$${t}`;
}
/** A ratio as a percent: 0.0725 -> 7.3%. */
export const pct = (v, digits = 1) => (isNum(v) ? `${fixed(v * 100, digits)}%` : DASH);
/** A percent already in points: 7.25 -> 7.3%. */
export const pts = (v, digits = 1) => (isNum(v) ? `${fixed(v, digits)}%` : DASH);
export const mult = (v) => (isNum(v) ? `${fixed(v, 2)}x` : DASH);
export const count = (v, digits = 0) => (isNum(v) ? v.toLocaleString('en-US', { maximumFractionDigits: digits }) : DASH);

/** A figure by its format key. `asRule` = the value is in a rule's units (15 for 15%). */
export function fmtBy(fmt, v, { asRule = false } = {}) {
  if (!isNum(v)) return DASH;
  if (fmt === 'pct') return asRule ? pts(v) : pct(v);
  if (fmt === 'money') return money(v);
  if (fmt === 'money2') return money(v, { cents: true });
  if (fmt === 'x') return mult(v);
  return count(v, Math.abs(v) < 100 && !Number.isInteger(v) ? 2 : 0);
}
export const fmtMetric = (key, v) => fmtBy(metricDef(key)?.fmt || 'num', v);

export const day = (iso) => (iso ? formatDate(`${String(iso).slice(0, 10)}T12:00:00`) : '');
// Server stamps are UTC without a zone mark.
export const when = (iso) => (iso ? formatDateTime(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`) : '');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** Month N of the model as words: "Month 14", or "Feb 2028" once the deal has a closing month. */
export function monthWords(model, n) {
  const start = model?.general?.startDate;
  if (!start) return `Month ${n}`;
  const y = Number(start.slice(0, 4)); const m = Number(start.slice(5, 7)) - 1 + n;
  return `${MONTHS[((m % 12) + 12) % 12]} ${y + Math.floor(m / 12)}`;
}
export const yearWords = (y) => `Year ${y}`;

export const VERDICTS = {
  pursue: { label: 'Pursue', tone: 'good' },
  lower: { label: 'Pursue at a Lower Price', tone: 'caution' },
  pass: { label: 'Pass', tone: 'bad' },
  none: { label: 'Not Judged Yet', tone: 'muted' },
};
/** "Pursue at $7,769,000 or below" - the verdict as one phrase. */
export function verdictWords(verdict, targetPrice) {
  const v = VERDICTS[verdict] || VERDICTS.none;
  if (verdict === 'lower' && isNum(targetPrice)) return `Pursue at ${money(targetPrice)} or Below`;
  return v.label;
}
export const verdictTone = (verdict) => TONE[(VERDICTS[verdict] || VERDICTS.none).tone];

export const US_STATES = ['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY'];

export const clone = (v) => JSON.parse(JSON.stringify(v));
export const plural = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

/** A server refusal in words. */
export const problemOf = (e, fallback = 'Something went wrong. Try again.') => {
  const d = e?.detail;
  if (d && typeof d === 'object' && typeof d.message === 'string') return d.message;
  return e?.message || fallback;
};

/** What a line on a deal's trail says. */
export function activityWords(a) {
  const status = (k) => ({ screening: 'Screening', underwriting: 'Underwriting', loi: 'LOI Out', contract: 'Under Contract', closed: 'Closed', passed: 'Passed' }[k] || k);
  switch (a.action) {
    case 'created': return 'started this deal';
    case 'demo_added': return 'added this demo deal';
    case 'status': { const [from, to] = String(a.detail).split(' -> '); return `moved it from ${status(from)} to ${status(to)}`; }
    case 'scenario_added': return `added the scenario "${a.detail}"`;
    case 'scenario_renamed': { const [from, to] = String(a.detail).split(' -> '); return `renamed "${from}" to "${to}"`; }
    case 'scenario_removed': return `removed the scenario "${a.detail}"`;
    case 'base_changed': return `made "${a.detail}" the base case`;
    case 'trashed': return a.detail === 'demo' ? 'removed the demo deals' : 'moved it to the Trash';
    case 'restored': return 'brought it back from the Trash';
    case 'dates': return `updated the key dates (${a.detail})`;
    case 'market_updated': return `updated the market study (${a.detail})`;
    case 'package_added': return `added the package "${a.detail}"`;
    case 'package_moved': return `took the package "${a.detail}" off this deal`;
    case 'package_removed': return `removed the package "${a.detail}"`;
    case 'reading_kept': return `kept ${a.detail || 'figures'} from a package reading`;
    default: return a.action;
  }
}

// The address inside the module: a page, or an open deal and its tab.
export const PAGES = ['uw-deals', 'uw-compare', 'uw-library'];
export const dealSub = (id, tab = 'summary') => `d:${id}:${tab}`;
export function parseSub(sub) {
  const m = /^d:([^:]+)(?::([a-z-]+))?$/.exec(sub || '');
  if (m) return { dealId: m[1], tab: m[2] || 'summary' };
  // `uw-deals:new` = Deals with New Deal open (the header's Quick Actions; lib/quickCreate.js).
  if (sub === 'uw-deals:new') return { page: 'uw-deals', fresh: true };
  return { page: PAGES.includes(sub) ? sub : 'uw-deals' };
}
