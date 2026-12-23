// Saves a signer's answers as they type (Neil, 12/22/2026: leave halfway, come
// back with the same link, and what was typed is still there). One save a few
// seconds after the last change - the public signing routes allow 30 requests
// a minute for a whole office - and at once when the page is hidden or closed.
import { useCallback, useEffect, useRef, useState } from 'react';

const SAVE_AFTER_MS = 6000;
const RETRY_MS = 20000;

export default function useSignProgress({ values, save }) {
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const dirty = useRef(false);
  const now = useRef({ values, save });
  useEffect(() => { now.current = { values, save }; });

  const flush = useCallback(async (opts) => {
    const { values: sent, save: send } = now.current;
    if (!dirty.current || !send) return;
    dirty.current = false;
    try {
      await send(sent, opts);
      setFailed(false);
    } catch {
      dirty.current = true;
      setFailed(true);
      setRetry(n => n + 1);
    }
  }, []);

  useEffect(() => {
    if (!dirty.current || !save) return undefined;
    const t = setTimeout(flush, retry ? RETRY_MS : SAVE_AFTER_MS);
    return () => clearTimeout(t);
  }, [values, save, retry, flush]);

  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flush({ keepalive: true }); };
    document.addEventListener('visibilitychange', onHide);
    return () => { document.removeEventListener('visibilitychange', onHide); flush({ keepalive: true }); };
  }, [flush]);

  const touch = useCallback(() => { dirty.current = true; }, []);
  return { touch, failed };
}
