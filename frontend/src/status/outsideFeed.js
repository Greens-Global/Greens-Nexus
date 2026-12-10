// The red "Service is reconnecting" bar, told what IT already knows (Neil,
// 12/10/2026). While the Nexus API is not answering, the app cannot ask it -
// so this reads the copy kept outside Nexus (functions/status-feed.js,
// docs/Nexus-Status.md): the same site, no sign-in, headlines only. Not set
// up, not reachable or nothing posted = nothing added to the bar.
import { useEffect, useState } from 'react';
import { formatTime } from '../lib/datetime';

const EVERY_MS = 60_000;

/** The words to add to the bar, or '' - pure, for the test. */
export function outsideWords(feed) {
  const open = feed?.enabled ? (feed.snapshot?.open || []) : [];
  const first = open.find((o) => o?.title);
  // Nothing posted yet: the uptime probe can still say it is not just this
  // person's connection (a check from the last 20 minutes only).
  const probe = feed?.enabled ? feed.probe : null;
  const fresh = probe?.at && Date.now() - Date.parse(probe.at) < 20 * 60_000;
  if (!first) return fresh && probe.ok === false ? `Our own check could not reach Nexus either at ${formatTime(probe.at)}.` : '';
  const more = open.length > 1 ? ` (and ${open.length - 1} more)` : '';
  const said = String(first.lastUpdate || '').trim().split('\n')[0].slice(0, 140);
  return `IT is on it: ${first.title}${more}${said ? ` - ${said}` : ''}`;
}

/** The words while `active` (the API is not answering); read again every minute. */
export function useOutsideStatus(active) {
  const [words, setWords] = useState('');
  useEffect(() => {
    if (!active) return undefined;
    let alive = true;
    const read = async () => {
      try {
        const r = await fetch('/status-feed', { cache: 'no-store', credentials: 'omit' });
        const type = r.headers.get('content-type') || '';
        if (!r.ok || !type.includes('json')) return;   // a site with no Function answers the app's own page
        const w = outsideWords(await r.json());
        if (alive) setWords(w);
      } catch { /* the copy is a nicety: no answer = nothing added */ }
    };
    read();
    const t = setInterval(read, EVERY_MS);
    return () => { alive = false; clearInterval(t); };
  }, [active]);
  return words;
}

