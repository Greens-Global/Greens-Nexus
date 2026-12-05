// Who is carrying what, for the Assign picker (Neil, 12/05/2026): the numbers
// behind "3 open, 1 needs a move" and "Off until 12/08/2026". They come from
// GET /task-tickets/assignees/load, inside the caller's own reach.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { matchPeople } from '../lib/peopleSearch';
import { formatDate } from '../lib/datetime';

// The last answer, so the picker opens with numbers at once and refreshes
// behind them. Keyed by nothing: it is the caller's own reach either way,
// and it is dropped whenever the signed-in person changes (a reload).
let lastLoad = null;

/** { email: { open, yours, offUntil } } - quiet on failure (an older server). */
export function useAssigneeLoad(enabled = true) {
  const [load, setLoad] = useState(lastLoad);
  useEffect(() => {
    if (!enabled || typeof api.getTicketAssigneeLoad !== 'function') return undefined;
    let alive = true;
    api.getTicketAssigneeLoad().then((rows) => {
      const map = {};
      for (const r of rows || []) if (r?.email) map[String(r.email).toLowerCase()] = r;
      lastLoad = map;
      if (alive) setLoad(map);
    }).catch(() => {});
    return () => { alive = false; };
  }, [enabled]);
  return load;
}

/** Who to offer, in order: the people already carrying tickets (the desk),
 *  those who are in first, the lightest load first - then, once something is
 *  typed, anyone in People who matches. */
export function assignChoices(people, load, q) {
  const byEmail = new Map((people || []).map((p) => [p.email, p]));
  if (q.trim()) return matchPeople(people || [], q).slice(0, 8);
  const desk = Object.keys(load || {}).map((e) => byEmail.get(e)).filter(Boolean);
  if (!desk.length) return (people || []).slice(0, 8);
  const off = (p) => (load[p.email]?.offUntil ? 1 : 0);
  return desk.sort((a, b) => off(a) - off(b) || (load[a.email]?.open || 0) - (load[b.email]?.open || 0) || a.name.localeCompare(b.name)).slice(0, 8);
}

export function loadWords(row) {
  if (!row) return { open: '', yours: '', off: '' };
  return {
    open: `${row.open || 0} open`,
    yours: row.yours ? `${row.yours} ${row.yours === 1 ? 'needs' : 'need'} a move` : '',
    off: row.offUntil ? `Off until ${formatDate(`${row.offUntil}T12:00:00`)}` : '',
  };
}
