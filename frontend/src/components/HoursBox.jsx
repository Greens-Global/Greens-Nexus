// A box for typing hours to add or take away, and the line that says how Nexus
// reads them before anyone saves (Neil, 12/31/2026). Hours are typed the way
// they are read, 41:31; a decimal still works, and one that looks like minutes
// (41.31) is spelled out, because 41.31 hours is 41h 19m.
import { formatHoursWords, parseHours } from '../lib/hoursText';

export function HoursBox({ value, onChange, width = 140, style, ...rest }) {
  return (
    <input className="form-input" type="text" autoComplete="off" placeholder="Like 41:31" value={value}
      onChange={(e) => onChange(e.target.value)} style={{ width, ...style }} {...rest} />
  );
}

// `have` is the balance now, when the hours change one; `show` words a balance.
export function hoursReading(text, { have = null, show = formatHoursWords } = {}) {
  const t = String(text ?? '').trim();
  if (!t || t === '-' || t === '+') return '';
  const hours = parseHours(t);
  if (hours === null) return 'Type hours and minutes, like 41:31. Use -5:27 to take away.';
  if (!hours) return '';
  const words = formatHoursWords(Math.abs(hours));
  const line = have === null ? `That is ${words}.`
    : `${hours > 0 ? 'Adds' : 'Takes away'} ${words}. New balance: ${show(have + hours)}.`;
  const slip = /^[+-]?(\d+)\.([0-5]\d)$/.exec(t);
  return slip && !['00', '25', '50'].includes(slip[2])
    ? `${line} For ${slip[1]} hours ${Number(slip[2])} minutes, type ${t.startsWith('-') ? '-' : ''}${slip[1]}:${slip[2]}.` : line;
}

export function HoursReading({ text, have, show, style }) {
  const line = hoursReading(text, { have, show });
  return line ? <div role="status" style={{ fontSize: 12, fontWeight: 400, color: 'var(--ink)', ...style }}>{line}</div> : null;
}
