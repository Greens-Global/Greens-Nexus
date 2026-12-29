import { useCallback, useEffect, useRef, useState } from 'react';
import { dialog } from '../../ui/dialog';

// Shown right away, saved behind (12/29/2026: "people shouldn't have to wait
// after clicking"). A small edit reads as made the moment it is made; the
// server hears of it meanwhile. When it is refused the old value comes back
// and the person is told - in the cell, or in a dialog when the cell is gone.
// Edits made one after another on the same cell are sent in that order.
export function useRightAway(kept, { fail = 'Could not save.', what = '' } = {}) {
  const [mine, setMine] = useState(null);          // { v } - shown before the server has it
  const [error, setError] = useState('');
  const line = useRef(Promise.resolve());
  const at = useRef(0);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  /** Show `v` now and do `work`. Answers true once it is kept, false when it was put back. */
  const put = useCallback((v, work) => {
    at.current += 1;
    const turn = at.current;
    setMine({ v });
    setError('');
    const run = line.current.then(work).then(() => {
      if (turn === at.current) setMine(null);
      return true;
    }).catch((e) => {
      const said = e?.message || fail;
      if (turn === at.current) setMine(null);
      if (here.current) setError(said);
      else dialog.alert(`${what ? `${what}: ` : ''}${said}`, { title: 'Not Saved' });
      return false;
    });
    line.current = run;
    return run;
  }, [fail, what]);
  return { value: mine ? mine.v : kept, waiting: !!mine, error, clear: useCallback(() => setError(''), []), put };
}
