// One quiet line when work is handed to someone who is away (Neil,
// 12/05/2026, the integration pass): "Priya is away 12/08/2026 to
// 12/12/2026, over this due date." under an assignee field, beside the
// local-time line (LocalTimeHint.jsx). Approved whole-day time off or leave
// only (backend/person_holds.away_on) - the dates, never the reason, exactly
// what the Contact Directory already tells everyone. With no due date it
// looks at today ("Priya is away through 12/12/2026.").
//
// It never blocks and never asks: a courtesy, in muted text - not orange,
// not a warning color. Nothing for yourself, nothing while it is loading,
// nothing when the answer does not come.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { FS } from '../lib/typeScale';
import { formatDate, toDateInputValue } from '../lib/datetime';

const DAY = /^\d{4}-\d{2}-\d{2}/;

/** The line for one person. `away` is { from, to }; `due` says a due date was the day asked about. */
export function awayLine(name, away, { due = false, day = '' } = {}) {
  if (!away?.to) return '';
  const who = name || 'This person';
  if (due) {
    const span = away.from === away.to ? `on ${formatDate(away.from)}` : `${formatDate(away.from)} to ${formatDate(away.to)}`;
    return `${who} is away ${span}, over this due date.`;
  }
  return away.to > day ? `${who} is away through ${formatDate(away.to)}.` : `${who} is away today.`;
}

export default function AwayHint({ emails, due = '', me = '', nameOf, style }) {
  const mine = String(me || '').toLowerCase();
  const key = useMemo(() => {
    const list = (Array.isArray(emails) ? emails : emails ? [emails] : [])
      .map((e) => String(e || '').trim().toLowerCase()).filter((e) => e && e !== mine);
    return [...new Set(list)].sort().join(',');
  }, [emails, mine]);
  const dueDay = DAY.test(String(due || '')) ? String(due).slice(0, 10) : '';
  const day = dueDay || toDateInputValue(new Date());
  const [got, setGot] = useState({ key: '', away: null });
  const [names, setNames] = useState(null);

  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    // A beat behind the picker, so stepping through people asks once.
    const t = setTimeout(() => {
      Promise.resolve().then(() => api.getAwayOn?.(key.split(','), day))
        .then((d) => { if (live) setGot({ key: `${key}|${day}`, away: d?.away || {} }); })
        .catch(() => { /* no answer, no line */ });
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [key, day]);

  const away = got.key === `${key}|${day}` ? got.away : null;
  const hit = away ? key.split(',').filter((e) => away[e]) : [];

  // Names come from the people pickers' own list - only once someone is away.
  useEffect(() => {
    if (!hit.length || nameOf || names) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getPeopleDirectory?.())
      .then((rows) => {
        if (!live) return;
        const map = new Map();
        for (const r of Array.isArray(rows) ? rows : []) if (r?.email) map.set(String(r.email).toLowerCase(), r.firstName || String(r.name || '').split(' ')[0] || '');
        setNames(map);
      })
      .catch(() => { if (live) setNames(new Map()); });
    return () => { live = false; };
  }, [hit.length, nameOf, names]);

  if (!hit.length || (!nameOf && !names)) return null;
  const first = (e) => (nameOf ? String(nameOf(e) || '').split(' ')[0] : names.get(e)) || '';
  return (
    <div data-away-hint="" style={{ fontSize: FS.label, color: 'var(--muted)', lineHeight: 1.4, marginTop: 4, ...style }}>
      {hit.map((e) => <div key={e}>{awayLine(first(e), away[e], { due: !!dueDay, day })}</div>)}
    </div>
  );
}
