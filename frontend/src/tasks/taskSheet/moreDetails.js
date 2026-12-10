// Whether a task's More Details is open (Tasks Round 2) - each person's own,
// kept in this browser, and the same on every task they open.
import { useState } from 'react';

export const MORE_DETAILS_KEY = 'nexus.taskSheet.moreDetails';
const keyFor = (email) => (email ? `${MORE_DETAILS_KEY}:${String(email).toLowerCase()}` : MORE_DETAILS_KEY);

export function readMoreDetails(email) {
  try { return localStorage.getItem(keyFor(email)) === 'open'; } catch { return false; }
}

/** -> [open, toggle] */
export function useMoreDetails(email) {
  const [open, setOpen] = useState(() => readMoreDetails(email));
  const toggle = () => setOpen((o) => {
    const next = !o;
    try { localStorage.setItem(keyFor(email), next ? 'open' : 'closed'); } catch { /* private mode */ }
    return next;
  });
  return [open, toggle];
}
