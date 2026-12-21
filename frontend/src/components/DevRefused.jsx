import { useEffect, useState } from 'react';
import { useMsal } from '@azure/msal-react';
import { DEV_REFUSED_EVENT, wasRefused } from '../lib/devSite';
import { BFF_MODE, bffLogout } from '../bffAuth';
import { clearOfflineReadCache } from '../lib/offline/read';

const PRODUCTION = 'https://nexus.greensglobal.com';

// The dev site without the Dev Access grant (Neil, 12/18/2026: "they should
// not have access to dev by default"; backend dev_access.py). api.js raises
// DEV_REFUSED_EVENT when the dev API answers its refusal; this page then
// covers the app - one plain page, a way to production and Sign Out. It never
// shows on production (the server there never answers that refusal).
export default function DevRefused() {
  const [refused, setRefused] = useState(wasRefused);
  const { instance, accounts } = useMsal();

  useEffect(() => {
    const on = () => setRefused(true);
    if (wasRefused()) on();
    window.addEventListener(DEV_REFUSED_EVENT, on);
    return () => window.removeEventListener(DEV_REFUSED_EVENT, on);
  }, []);

  if (!refused) return null;
  const account = instance.getActiveAccount?.() || accounts?.[0];
  const signOut = () => (BFF_MODE ? bffLogout()
    : clearOfflineReadCache().then(() => instance.logoutRedirect({ account, postLogoutRedirectUri: window.location.origin })));

  return (
    <div className="nx-dev-refused" role="alertdialog" aria-modal="true" aria-labelledby="nx-dev-refused-title">
      <div className="nx-dev-refused-body">
        <img className="nx-dev-refused-mark" src="/brand/nexus-n.png" alt="" aria-hidden="true" />
        <h1 id="nx-dev-refused-title">You don't have access to the dev site</h1>
        <p>
          The dev site is where IT tests changes before they reach Nexus. It is open only to people IT adds.
          Ask IT if you need it.
        </p>
        <div className="nx-dev-refused-actions">
          <a className="primary-btn" href={PRODUCTION}>Go to Nexus</a>
          <button type="button" className="secondary-btn" onClick={signOut}>Sign Out</button>
        </div>
        {account?.username && <p className="nx-dev-refused-who">Signed in as {account.username}</p>}
      </div>
    </div>
  );
}
