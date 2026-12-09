// A head start on sign-in (12/07/2026). On production the app's first reads
// ran one after another - the sign-in check, then the policy check, then the
// role and the groups, about 0.4 s each - before any screen could ask for its
// own data. The role and the groups do not depend on the policy answer, so
// they now start beside it, the moment the sign-in check says yes.
//
// Nothing else changes: api.js keeps one answer per address for a short while
// (cachedGet - /roles/me a minute, /groups 30 seconds), so RoleContext's own
// reads pick these up instead of sending a second request, and its retries
// and its 401 recovery stay its own. A head start that fails is dropped
// (cachedGet forgets a failed read), and RoleContext reads for itself.
//
// Not with no signal: RoleContext then opens on the copy kept on this phone
// (lib/offline/read.js), and a request that cannot go anywhere would only
// raise the "reconnecting" bar. Act As is safe: the session header is on
// api.js from the moment it loads, and an Act As session that turns out to
// have ended clears every kept answer (setActAsSessionId).
import { api } from '../api';

export function warmStart() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  for (const read of [api.getMyRole, api.getGroups]) {
    try { Promise.resolve(read()).catch(() => {}); } catch { /* a head start only */ }
  }
}
