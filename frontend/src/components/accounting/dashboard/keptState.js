import { useState } from 'react';
import { identityKey } from '../../../lib/offline/identity';

// What a person has typed on the dashboard and not saved yet (the code review
// of 01/01/2027): the commentary and the balance sheet explanations went with
// the tab the moment another one was opened. Kept in this browser tab's memory
// only - never saved in the browser - for the person, and the Act As session,
// who typed it.
let owner = '';
const kept = new Map();

const mine = () => {
  const who = identityKey();
  if (who !== owner) { kept.clear(); owner = who; }
  return kept;
};

/** useState whose value is still there when the screen is opened again. */
export function useKeptState(name, initial) {
  const [value, setValue] = useState(() => mine().get(name) ?? initial);
  const set = (next) => setValue((cur) => {
    const v = typeof next === 'function' ? next(cur) : next;
    mine().set(name, v);
    return v;
  });
  return [value, set];
}
