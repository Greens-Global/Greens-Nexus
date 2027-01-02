// readThrough for the app shell (field offline, Neil 11/03/2026): the same
// rule as store.readThrough, with the store loaded only when it is needed -
// on a phone with no signal, or after a read that got no answer - so the
// shell's first paint carries none of it. Online, the answer is saved in the
// background for next time.
import { clearAppBadge } from '../appBadge';
import { clearShare } from '../shareTarget';

const store = () => import('./store');

/** `onCache(savedAt)`: the answer came from the phone (so the screen can say so). */
export async function offlineRead(name, fetcher, { onCache } = {}) {
  const kept = async () => {
    try {
      const hit = await (await store()).getCached(name);
      if (hit) { onCache?.(hit.savedAt); return hit; }
    } catch { /* nothing kept */ }
    return null;
  };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const hit = await kept();
    if (hit) return hit.data;
  }
  let data;
  try {
    data = await fetcher();
  } catch (e) {
    if (!e?.status) {
      const hit = await kept();
      if (hit) return hit.data;
    }
    throw e;
  }
  store().then((m) => m.putCached(name, data)).catch(() => {});
  return data;
}

/** Clear the phone's offline read cache and WAIT for it (bounded, so a stuck
 *  IndexedDB never holds up a sign out). Called before every sign-out
 *  navigation - BFF (bffLogout) and MSAL (TopHeader / MobileMenu) - and on a
 *  person change (bffAuth's purge). The outbox is left alone: unsent changes
 *  are the person's work and only ever send as them. What was shared into
 *  Nexus and not used yet (lib/shareTarget.js) and the count on the app's
 *  icon (lib/appBadge.js) are this person's too, and go with the cache. */
export async function clearOfflineReadCache(maxMs = 1500) {
  let timer;
  clearAppBadge();
  try {
    await Promise.race([
      Promise.all([store().then((m) => m.clearReadCache()), clearShare()]),
      new Promise((resolve) => { timer = setTimeout(resolve, maxMs); }),
    ]);
  } catch { /* nothing kept, or no IndexedDB here */ } finally { clearTimeout(timer); }
}
