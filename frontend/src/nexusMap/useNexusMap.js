// Fetches the map file the build wrote (/nexus-map.json - scripts/nexus-map).
// It is a static file of the site, like /version.json, not a server call, so
// it does not go through api.js. `no-cache` asks the site every time, so the
// map on screen is this build's and never an older one's.
import { useCallback, useEffect, useState } from 'react';

export const MAP_URL = '/nexus-map.json';

const usable = (map) => !!map && typeof map === 'object' && !!map.modules && typeof map.modules === 'object' && !!map.totals;

export function useNexusMap() {
  const [state, setState] = useState({ status: 'loading', map: null });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    fetch(MAP_URL, { cache: 'no-cache', credentials: 'omit' })
      // A site with no map answers with the app's own page: not JSON, so "missing".
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((map) => {
        if (!live) return;
        setState(usable(map) ? { status: 'ready', map } : { status: 'missing', map: null });
      })
      .catch(() => { if (live) setState({ status: 'missing', map: null }); });
    return () => { live = false; };
  }, [tries]);
  const retry = useCallback(() => { setState({ status: 'loading', map: null }); setTries((n) => n + 1); }, []);
  return { ...state, retry };
}
