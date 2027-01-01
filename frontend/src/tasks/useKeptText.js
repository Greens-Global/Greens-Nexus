// A box that saves itself when it is left (a task's title, a text custom
// field): the words in it stay when the save is refused, the way a
// description's do (DescriptionInput) - "typed words survive a refused save"
// (Neil, 12/22/2026). Kept outside the box, by task and field, so they are still
// there when the sheet stepped away or closed before the answer.
import { useReducer, useState } from 'react';

const unsaved = new Map();   // key -> { words, before, failed }

/** useKeptText(key, value, save) -> { words, type, leave, failed }
 *  `save(words)` may answer a promise; without one (a form's own field) the
 *  words are the form's and nothing is kept. `key` '' keeps nothing either.
 *  The component must be remounted for another key (React's `key`). */
export function useKeptText(key, value, save) {
  const held = key ? unsaved.get(key) : undefined;
  const [words, setWords] = useState(() => held?.words ?? value);
  // The saved text the box was last in step with. A new one (another person's
  // save, or the server's own spelling of this one) is taken only while
  // nothing here is typed and unsaved.
  const [was, setWas] = useState(value);
  const [, redraw] = useReducer((n) => n + 1, 0);
  if (value !== was) {
    setWas(value);
    const inStep = held ? !held.failed && words === held.words && value !== held.before : words === was;
    if (inStep) setWords(value);
  }
  const leave = (next = words) => {
    setWords(next);
    if (next === value) { unsaved.delete(key); redraw(); return; }
    const saving = save(next);
    if (!key || typeof saving?.then !== 'function') return;
    const mine = { words: next, before: value, failed: false };
    unsaved.set(key, mine);
    saving.then(
      () => { if (unsaved.get(key) === mine) { unsaved.delete(key); redraw(); } },
      () => { mine.failed = true; redraw(); },
    );
  };
  return { words, type: setWords, leave, failed: !!held?.failed && words !== value };
}
