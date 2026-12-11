// Fetches the map file the build wrote (/nexus-map.json - scripts/nexus-map).
// It is a static file of the site, like /version.json, not a server call, so
// it does not go through api.js. `no-cache` asks the site every time, so the
// map on screen is this build's and never an older one's.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';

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

const STALE_MS = 2 * 60 * 1000;

// What only the server knows (GET /nexus-map/pulls, /detail): the pull
// requests open on GitHub right now, and - for IT - Under the Hood. Asked
// when the tab opens and again when the window comes back after two minutes,
// so the map follows pull requests as they open, change and merge. Both are
// extras: a server that does not answer leaves the map exactly as it was.
export function useMapServer() {
  const [pulls, setPulls] = useState(null);     // null until the server answers
  const [detail, setDetail] = useState(null);
  const askedAt = useRef(0);
  const askedDetail = useRef(false);
  useEffect(() => {
    let live = true;
    const ask = () => {
      askedAt.current = Date.now();
      // From inside a promise: whatever goes wrong here is quiet.
      Promise.resolve().then(() => api.nexusMapPulls()).then((answer) => {
        if (!live || !answer) return;
        // `testing`: merged to the dev site, not in production yet (null = not said).
        setPulls(answer.enabled ? { list: answer.pulls || [], asOf: answer.asOf || '', testing: Array.isArray(answer.testing) ? answer.testing : null } : null);
        if (answer.detail && !askedDetail.current) {
          askedDetail.current = true;
          Promise.resolve().then(() => api.nexusMapDetail()).then((d) => { if (live && d && d.modules) setDetail(d); }).catch(() => {});
        }
      }).catch(() => {});
    };
    ask();
    const onBack = () => { if (document.visibilityState === 'visible' && Date.now() - askedAt.current > STALE_MS) ask(); };
    document.addEventListener('visibilitychange', onBack);
    window.addEventListener('focus', onBack);
    return () => { live = false; document.removeEventListener('visibilitychange', onBack); window.removeEventListener('focus', onBack); };
  }, []);
  return { pulls, detail };
}
