// Passwords - a revealed password hides itself (12/01/2026): HIDE_AFTER_MS
// after it was shown, and at once when the browser tab is hidden (another
// tab, a minimized window, a locked phone), so a password never sits on an
// unattended screen. The one place for it: the login sheet
// (CredentialDrawer.jsx) and the Personal section (PersonalVault.jsx).
import { useEffect, useRef } from "react";

export const HIDE_AFTER_MS = 30000;

/** `shown`: falsy while nothing is on screen; any new value (a new reveal)
 *  starts the clock again. `hide` puts the dots back. */
export function useAutoHide(shown, hide, ms = HIDE_AFTER_MS) {
  const hideRef = useRef(hide);
  useEffect(() => { hideRef.current = hide; });
  useEffect(() => {
    if (!shown) return undefined;
    const t = setTimeout(() => hideRef.current(), ms);
    const onVisibility = () => { if (document.visibilityState === "hidden") hideRef.current(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { clearTimeout(t); document.removeEventListener("visibilitychange", onVisibility); };
  }, [shown, ms]);
}
