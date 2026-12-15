import { createContext, useContext, useEffect } from 'react';
import { Minimize2 } from 'lucide-react';

// Accounting's Full Screen (Neil, 12/14/2026: "there is a full screen option
// not just full width option I like that and don't want to lose that ... when
// in full screen mode there should be a clear option to exit"). Two steps, one
// ladder:
//   Full Width   the left menu folds away, the header stays (on by default)
//   Full Screen  the header goes too - the screen's own toolbar and its table
//                take the whole window. Reports' "Fill the Screen" (Oct 2026)
//                became this, for every Accounting screen.
// Leaving it is never a guess: one line across the top of the window names the
// page and ends in a solid Exit Full Screen button, and Esc leaves too (after
// closing whatever is open on top). It is not kept: every visit starts out of it.

export const AcctFullScreen = createContext(null);
/** { on, toggle, exit } inside Accounting; null elsewhere (a screen then keeps its own). */
export const useAcctFullScreen = () => useContext(AcctFullScreen);

const CLASS = 'nx-acct-fullscreen';

/** The html class and Esc while Full Screen is on. */
export function useFullScreenEffects(on, exit) {
  useEffect(() => {
    if (!on) return undefined;
    const root = document.documentElement;
    root.classList.add(CLASS);
    const onKey = (e) => {
      // Esc closes whatever is open on top first (a dropdown, an entry, a menu).
      if (e.key === 'Escape' && !document.querySelector('.modal-overlay, [role="listbox"], [role="dialog"], [role="menu"]')) exit();
    };
    window.addEventListener('keydown', onKey);
    return () => { root.classList.remove(CLASS); window.removeEventListener('keydown', onKey); };
  }, [on, exit]);
}

/** The line across the top of the window in Full Screen: where you are, and the way out. */
export function FullScreenLine({ trail, onExit }) {
  return (
    <div className="acct-fs-line" role="region" aria-label="Full Screen">
      <span className="acct-fs-trail">{trail}</span>
      <button type="button" className="acct-fs-exit" onClick={onExit} title="Exit Full Screen (Esc)">
        <Minimize2 size={14} aria-hidden="true" /> Exit Full Screen <kbd>Esc</kbd>
      </button>
    </div>
  );
}
