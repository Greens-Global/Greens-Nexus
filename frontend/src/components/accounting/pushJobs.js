import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';

// A push to Intacct finishes behind the person who pressed it (12/29/2026:
// "people shouldn't have to wait after clicking push"). The press is answered
// at once with a push JOB (backend/ama_push_queue.py); the screen asks how far
// it is and says Pushed only when Intacct confirmed. Leaving the page changes
// nothing: the server finishes, and whoever comes back sees the result.

const POLL_MS = [400, 700, 1000, 1500];        // soon at first: one entry takes a few seconds
const DONE = 'done';
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Ask how far a push is until it is finished: the finished job, or null once
 *  `alive()` says nobody is looking. A read that fails is asked again - it
 *  says nothing about the push itself. */
export async function waitForPush(id, { onTick, alive = () => true } = {}) {
  for (let n = 0; ; n += 1) {
    await wait(POLL_MS[Math.min(n, POLL_MS.length - 1)]);
    if (!alive()) return null;
    let jobs = null;
    try { jobs = (await api.getAskPushJobs()).jobs || []; } catch { /* asked again */ }
    if (!alive()) return null;
    const job = jobs?.find((j) => j.id === id);
    if (job) onTick?.(job);
    if (job?.state === DONE) return job;
    if (jobs && !job) return { id, state: DONE, gone: true, results: [], reviews: [], total: 0, done: 0, reviewIds: [], doneIds: [] };   // read on another screen
  }
}

export const putAway = (job) => (job.gone ? undefined : Promise.resolve(api.seenAskPushJob?.(job.id)).catch(() => {}));

/** ONE press (Neil, 12/23/2026: "fold into push"): each entry is read from
 *  Intacct, checked and sent in the same step. An entry with a reason not to
 *  go is held and named; the rest still go. `run(ids)` settles as soon as the
 *  server has the push; `onDone(job)` when it is finished. With `resume` a
 *  push pressed earlier is picked up where it is. */
export function usePushNow(onDone, { resume = false } = {}) {
  const [jobs, setJobs] = useState([]);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; });
  const put = useCallback((job) => setJobs((all) => (all.some((j) => j.id === job.id) ? all.map((j) => (j.id === job.id ? job : j)) : [...all, job])), []);
  const watch = useCallback(async (job) => {
    put(job);
    const end = job.state === DONE ? job : await waitForPush(job.id, { onTick: put, alive: () => alive.current });
    if (!end) return;
    if (end.gone) setJobs((all) => all.filter((j) => j.id !== end.id));
    putAway(end);
    done.current?.(end);
  }, [put]);
  useEffect(() => {
    alive.current = true;
    if (resume) Promise.resolve(api.getAskPushJobs?.()).then((d) => { if (alive.current) (d?.jobs || []).forEach(watch); }).catch(() => {});
    return () => { alive.current = false; };
  }, [resume, watch]);
  const run = async (ids) => {
    const all = [...new Set(ids)];
    if (!all.length) return null;
    setError(''); setStarting(true);
    setJobs((cur) => cur.filter((j) => j.state !== DONE));
    try {
      const { job } = await api.startAskPush({ ids: all });
      watch(job);
      return job;
    } catch (e) {
      setError(`Nothing was sent. ${e?.message || 'The push could not be started.'}`);
      return null;
    } finally {
      setStarting(false);
    }
  };
  const open = jobs.filter((j) => j.state !== DONE);
  const results = jobs.flatMap((j) => j.results || []);
  const sum = (k) => open.reduce((n, j) => n + (j[k] || 0), 0);
  return {
    run, error, starting, busy: open.length > 0,
    progress: open.length ? { done: sum('done'), total: sum('total') } : null,
    result: results.length ? { dryRun: jobs.some((j) => j.dryRun), results } : null,
    // Every line of a push, and those whose answer is in: a list reads a line
    // Pushing until it has read the line again after that answer.
    sent: jobs.flatMap((j) => (j.reviewIds || []).map((id) => ({ id, key: `${j.id}:${id}` }))),
    landed: jobs.flatMap((j) => (j.state === DONE ? j.reviewIds || [] : j.doneIds || []).map((id) => `${j.id}:${id}`)),
    reset: () => { setError(''); setJobs((cur) => cur.filter((j) => j.state !== DONE)); },
  };
}
