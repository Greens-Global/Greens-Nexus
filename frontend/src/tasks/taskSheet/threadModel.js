// The rows of a task's conversation (TaskThread.jsx) and the comments it
// reads, kept apart from the component so the rules can be tested alone.
//   - a comment thread is one row; pinned threads stay first, as the old
//     Comments tab had them
//   - a change is one quiet line from the task's Activity - the same rows the
//     Activity tab showed, never a second log; a save's field edits fold into
//     one line (groupFieldChanges), and a line that stands for one change
//     carries it, so the screen can show its From -> To
//   - a day line between days, never a date on every row
// The views keep what the old tabs offered: All, Comments, and Field Changes
// (every recorded change on its own).
import { useCallback, useEffect, useRef, useState } from 'react';
import { threadComments } from '../lib';
import { groupFieldChanges, historyFieldName } from '../fieldHistory';
import { dayLabel } from '../../tickets/TicketThread';

const asUtc = (iso) => (/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
export const msOf = (iso) => (iso ? new Date(asUtc(String(iso))).getTime() : NaN);
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

// A comment is already in the thread as itself; its "commented" row is not
// said twice.
const SAID_BY_THE_COMMENT = new Set(['commented']);

export const THREAD_VIEWS = [['all', 'All'], ['comments', 'Comments'], ['changes', 'Field Changes']];

/** The thread's rows in order.
 *  -> { pinned: [thread], rows: [{ kind: 'day' | 'thread' | 'event', ... }] } */
export function buildTaskThread({ comments, activity, customFields = [], view = 'all', now = Date.now() }) {
  const threads = threadComments(comments || []);
  const pinned = view === 'changes' ? [] : threads.filter((th) => th.root.pinned);
  const items = [];
  if (view !== 'changes') {
    for (const th of threads) {
      if (th.root.pinned) continue;
      items.push({ kind: 'thread', id: `c:${th.root.id}`, at: msOf(th.root.createdAt), thread: th });
    }
  }
  if (view !== 'comments') {
    const list = (activity || []).filter((a) => a && !SAID_BY_THE_COMMENT.has(a.type));
    const shown = view === 'changes' ? list.filter((a) => a.change) : groupFieldChanges(list, customFields);
    for (const a of shown) {
      // The one change a line stands for, shown From -> To beside it: every
      // line under Field Changes; under All a status move or a save that
      // touched a single field (a fold of several stays one line).
      const one = view === 'changes' ? a.change
        : a.type === 'field_changed' ? (a.changes?.length === 1 ? a.changes[0] : null)
          : a.type === 'status_changed' ? a.change : null;
      const text = view === 'changes' ? `changed ${historyFieldName(a.change, customFields)}`
        : a.type === 'status_changed' && a.change ? 'changed the status' : (a.detail || '');
      items.push({ kind: 'event', id: `a:${a.id}`, at: msOf(a.at), actorId: a.actorId, text, one });
    }
  }
  // By time; a row with no readable time keeps the order it came in.
  items.forEach((it, i) => { it.i = i; });
  items.sort((x, y) => {
    const a = Number.isNaN(x.at) ? Infinity : x.at; const b = Number.isNaN(y.at) ? Infinity : y.at;
    return a - b || x.i - y.i;
  });
  const rows = [];
  let lastDay = null;
  for (const it of items) {
    if (!Number.isNaN(it.at)) {
      const day = dayKey(it.at);
      if (day !== lastDay) { rows.push({ kind: 'day', id: `day:${it.id}`, label: dayLabel(it.at, now) }); lastDay = day; }
    }
    rows.push(it);
  }
  return { pinned, rows };
}

/** What changes on a task when anybody comments on it, edits, resolves or
 *  reacts to a comment: the server moves modifiedAt for each. */
export const commentStamp = (task) => `${task?.modifiedAt || ''}:${(task?.commentIds || []).length}`;

/** The comments, read once per task, again on every reload(), and again when
 *  `stamp` moves (commentStamp - somebody else commented while the task is
 *  open). A failed read keeps what was read before and says so. Posting moves
 *  the stamp while reload() is still reading, so an answer is dropped only
 *  when a later one is already on screen, never because another was asked for
 *  - or your own comment waited for the second read.
 *  -> [comments (null until a read lands), reload, failed] */
export function useTaskComments(taskId, getComments, stamp = '') {
  const [state, setState] = useState({ for: null, list: null, failed: false });
  const [tick, setTick] = useState(0);
  const read = useRef(getComments);
  useEffect(() => { read.current = getComments; });
  const order = useRef({ task: null, asked: 0, shown: 0 });
  useEffect(() => {
    let live = true;
    const o = order.current;
    o.task = taskId;
    const turn = o.asked += 1;
    Promise.resolve(read.current?.(taskId))
      .then((r) => {
        if (o.task !== taskId || turn < o.shown) return;
        o.shown = turn;
        setState({ for: taskId, list: Array.isArray(r) ? r : [], failed: false });
      })
      .catch(() => { if (live) setState((s) => ({ for: taskId, list: s.for === taskId ? s.list : null, failed: true })); });
    return () => { live = false; };
  }, [taskId, tick, stamp]);
  const reload = useCallback(() => {
    setState((s) => (s.failed ? { ...s, failed: false } : s));
    setTick((n) => n + 1);
  }, []);
  const mine = state.for === taskId;
  return [mine ? state.list : null, reload, mine && state.failed];
}
