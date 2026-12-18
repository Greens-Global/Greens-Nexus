// Task-keyed panels keep confirmed rows visible while they refresh.
import { useCallback, useEffect, useRef, useState } from 'react';

export function useTaskRows(fetchRows, taskId, revision) {
  const [rows, setRows] = useState(null);
  const [readFailed, setReadFailed] = useState(false);
  const activeRead = useRef(null);

  const reload = useCallback(() => {
    const request = fetchRows(taskId);
    activeRead.current = request;
    return request.then(result => {
      if (activeRead.current !== request) return;
      activeRead.current = null;
      setRows(result || []);
      setReadFailed(false);
    }, () => {
      if (activeRead.current !== request) return;
      activeRead.current = null;
      setReadFailed(true);
    });
  }, [fetchRows, taskId]);

  useEffect(() => {
    reload();
    return () => { activeRead.current = null; };
  }, [reload, revision]);

  const commit = (change) => {
    setRows(change);
    // A read that began before this write may return stale rows. Replace it
    // so independent server changes covered by that refresh still arrive.
    if (activeRead.current) reload();
  };
  return { rows, readFailed, reload, commit };
}
