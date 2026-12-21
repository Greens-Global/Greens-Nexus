// Is this the dev site (Neil, 12/18/2026; backend dev_guard.py / dev_access.py).
// The SERVER says - GET /version carries `dev` and, once the weekly copy has
// run, `copiedAt` - so a pull request's preview (it reaches the dev API) and
// the dev site itself both show the bar, and production never can.
import { api } from '../api';
import { useEffect, useState } from 'react';

// The dev API's refusal for someone without the Dev Access grant - the same
// words as backend dev_access.REFUSAL (keep the two in step).
export const DEV_REFUSAL = "You don't have access to the dev site. Ask IT if you need it.";
export const DEV_REFUSED_EVENT = 'nexus:dev-refused';

let asked = null;

export function devSiteInfo() {
  if (!asked) {
    asked = api.getHere()
      .then((v) => ({ dev: !!v?.dev, copiedAt: v?.copiedAt || '' }))
      .catch(() => { asked = null; return { dev: false, copiedAt: '' }; });
  }
  return asked;
}

export function useDevSite() {
  const [info, setInfo] = useState({ dev: false, copiedAt: '' });
  useEffect(() => {
    let live = true;
    devSiteInfo().then((v) => { if (live) setInfo(v); });
    return () => { live = false; };
  }, []);
  return info;
}

// The refusal can arrive (the first /roles/me) before the page that shows it
// has mounted, so it is remembered here as well as announced.
let refused = false;
export function wasRefused() { return refused; }
export function markRefused() {
  refused = true;
  window.dispatchEvent(new CustomEvent(DEV_REFUSED_EVENT));
}

/** A 403 that is the dev site's refusal. */
export function isDevRefusal(status, detail) {
  return status === 403 && detail === DEV_REFUSAL;
}
