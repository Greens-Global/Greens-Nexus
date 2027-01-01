// Back closes a hand-built panel that fills a phone, instead of leaving the
// screen behind it (phone review, 01/01/2027: Ask HR, Reimbursements, Purchase
// Requests, an open login). The shared Modal does this itself. Work typed in
// the panel is asked about first, in the same words as its X.
import { useBackToClose } from './useBackToClose';
import { confirmDiscard, dialogIsDirty } from './dialogGuard';

/** `on`: the panel is open and fills the screen. `ref`: its backdrop (or the
 *  panel, when the dimmed page is a sibling). */
export function usePanelBack(on, ref, close) {
  useBackToClose(on, () => {
    if (!dialogIsDirty(ref.current)) { close(); return; }
    confirmDiscard().then((ok) => { if (ok) close(); });
  });
}
