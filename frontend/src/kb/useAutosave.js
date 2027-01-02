// One autosave for the page editor and the course builder (01/01/2027 review).
// Each had its own, with the same three holes: words typed while a save was on
// its way were marked Saved and never sent, one failed save ended autosaving
// without a word, and leaving the module asked nothing.
//
//   send()   sends what is on the screen NOW; throws when it was not taken.
//   touch()  something changed.
//   save()   save now; resolves what send() answered, or null when it failed.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setInlineDirty } from '../lib/dialogGuard';

const PAUSE_MS = 1500;    // after the last keystroke
const LONGEST_MS = 12000; // somebody who never pauses is saved all the same
const RETRY_MS = 8000;

export default function useAutosave(send, { key, label, onError }) {
  const fns = useRef({ send, onError });
  useLayoutEffect(() => { fns.current = { send, onError }; });
  const [state, setState] = useState({ dirty: false, saving: false, savedAt: '', failed: false });
  const edits = useRef(0);      // how many changes so far
  const since = useRef(0);      // when the oldest unsaved one was made
  const timer = useRef(null);
  const running = useRef(null);
  const alive = useRef(true);
  const saveRef = useRef(null);
  const arm = useCallback((ms) => { clearTimeout(timer.current); timer.current = setTimeout(() => saveRef.current?.(), ms); }, []);

  const save = useCallback(async () => {
    clearTimeout(timer.current);
    while (running.current) await running.current;   // one at a time: the second would carry a version the first just replaced
    const at = edits.current;
    const work = (async () => {
      if (alive.current) setState((s) => ({ ...s, saving: true }));
      try {
        const out = await fns.current.send();
        const more = edits.current !== at;
        if (alive.current) setState({ dirty: more, saving: false, savedAt: new Date().toISOString(), failed: false });
        since.current = more ? Date.now() : 0;
        if (!more) setInlineDirty(key, false);   // now, not at the next paint: the caller may leave the screen on this answer
        if (more && alive.current) arm(PAUSE_MS);
        return out || true;
      } catch (e) {
        if (alive.current) setState((s) => ({ ...s, saving: false, failed: true }));
        fns.current.onError?.(e);
        if (e?.status !== 409 && alive.current) arm(RETRY_MS);   // somebody else's version is not fixed by trying again
        return null;
      }
    })();
    running.current = work;
    const out = await work;
    running.current = null;
    return out;
  }, [arm, key]);
  useLayoutEffect(() => { saveRef.current = save; });

  const touch = useCallback(() => {
    edits.current += 1;
    since.current = since.current || Date.now();
    setState((s) => (s.dirty ? s : { ...s, dirty: true }));
    arm(Date.now() - since.current > LONGEST_MS ? 0 : PAUSE_MS);
  }, [arm]);
  const clean = useCallback(() => { clearTimeout(timer.current); since.current = 0; setInlineDirty(key, false); setState((s) => ({ ...s, dirty: false, failed: false })); }, [key]);

  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(timer.current); }; }, []);
  // Leaving the module, signing out, closing the tab: the app's own question, with a Save that saves.
  useEffect(() => {
    setInlineDirty(key, state.dirty, { labels: [label], save: async () => !!(await saveRef.current?.()) });
    return () => setInlineDirty(key, false);
  }, [key, label, state.dirty]);

  const words = state.saving ? 'Saving' : state.failed ? 'Not saved yet' : state.dirty ? 'Unsaved changes' : '';
  return { ...state, words, touch, save, clean };
}
