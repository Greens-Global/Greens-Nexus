// A task's conversation on a computer (Tasks Round 2, "a task is one
// conversation" - the shape the ticket sheet already has, TicketThread.jsx):
// the comments and the task's activity in ONE time order.
//   - a comment is drawn as it always was (CommentThread: replies, reactions,
//     assigned comments, @mentions, files, edit / delete / pin / resolve)
//   - a change (priority set, date moved, completed...) is one quiet line,
//     read from the task's Activity - the same rows the Activity tab showed,
//     never a second log; a save's field edits fold into one line, and a line
//     that stands for one change shows its From -> To
//   - a day line between days, never a date on every row
//   - pinned threads stay first, as the Comments tab had them
// The view switch keeps what the old tabs offered: All, Comments Only, and
// Field Changes (every recorded change on its own, From -> To).
// The rows are worked out in threadModel.js; the comment box is TaskComposer.jsx.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity as ActivityIcon } from 'lucide-react';
import { api } from '../../api';
import { useTasks } from '../TasksContext';
import { NX, FONT } from '../theme';
import { usePeople } from '../components';
import CommentThread from '../CommentThread';
import { CommentsNotLoaded } from '../TaskDetailDrawer';
import { HistoryChange } from '../FieldHistoryPopover';
import { useHistoryCtx } from '../fieldHistoryContext';
import { SkeletonBlocks } from '../../components/AsyncState';
import { formatTime } from '../../lib/datetime';
import { buildTaskThread } from './threadModel';

export default function TaskThread({ task, comments, nameOf, myEmail, attachments, handlers, focusComment = null, view = 'all', readFailed = false, onRetry }) {
  const { customFields = [] } = useTasks();
  const people = usePeople();
  const ctx = useHistoryCtx(nameOf);
  // The rows carry the task they were read for: the sheet keeps this thread
  // on screen when it steps to another task (a subtask, its main task), and
  // the lines of the task just left must not show under this one.
  const [got, setGot] = useState(null);   // { taskId, rows }
  const activity = got?.taskId === task.id ? got.rows : null;
  const count = comments ? comments.length : -1;
  // The quiet lines: the Activity rows, re-read whenever the task moves or a
  // comment lands.
  useEffect(() => {
    let live = true;
    const taskId = task.id;
    Promise.resolve().then(() => api.getTaskActivity(taskId))
      .then((rows) => { if (live) setGot({ taskId, rows: Array.isArray(rows) ? rows : [] }); })
      // A failed re-read keeps this task's lines; another task's are never kept.
      .catch(() => { if (live) setGot((g) => (g?.taskId === taskId ? g : { taskId, rows: [] })); });
    return () => { live = false; };
  }, [task.id, task.modifiedAt, task.status, task.completed, count]);

  const { pinned, rows } = useMemo(
    () => buildTaskThread({ comments, activity, customFields, view }),
    [comments, activity, customFields, view],
  );

  // Land on the comment the sheet was opened for, once the list is in: the
  // comment itself, else its thread's root (a resolved thread opens folded).
  const listRef = useRef(null);
  const focused = useRef(null);
  useEffect(() => {
    if (!focusComment || comments === null || !listRef.current) return;
    if (focused.current === focusComment) return;
    const find = (id) => (id ? listRef.current.querySelector(`[data-comment-id="${CSS.escape(id)}"]`) : null);
    const el = find(focusComment.id) || find(focusComment.threadId);
    if (!el) return;
    focused.current = focusComment;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    el.scrollIntoView?.({ block: 'center', behavior: still ? 'auto' : 'smooth' });
    el.animate?.([{ boxShadow: `0 0 0 2px ${NX.blue}` }, { boxShadow: `0 0 0 2px ${NX.blue}`, offset: 0.7 }, { boxShadow: '0 0 0 2px transparent' }],
      { duration: still ? 1 : 2400 });
  }, [focusComment, comments]);

  // Under a day line a comment shows its time alone (12/11/2026); a pinned
  // one stands above the days and keeps its date.
  const thread = (th, timeOnly = true) => (
    <CommentThread key={th.root.id} thread={th} taskId={task.id} nameOf={nameOf} myEmail={myEmail} people={people}
      attachments={attachments} recordLinks timeOnly={timeOnly} {...handlers} />
  );
  // Under Field Changes the comments are not on screen, read or not.
  const unread = readFailed && view !== 'changes';
  const loading = (comments === null && !readFailed) || activity === null;
  const empty = !loading && !unread && !pinned.length && !rows.length;

  return (
    <div ref={listRef} className="tsk-thread" data-testid="task-thread">
      {pinned.length > 0 && <div className="tsk-pinned">{pinned.map((th) => thread(th, false))}</div>}
      {rows.map((r) => {
        if (r.kind === 'day') return <div key={r.id} className="tsk-day" role="separator">{r.label}</div>;
        if (r.kind === 'thread') return <div key={r.id} className="tsk-item">{thread(r.thread)}</div>;
        const who = (nameOf(r.actorId) || r.actorId || 'Someone').split(' ')[0];
        return (
          <div key={r.id} className="tsk-ev" data-testid="task-thread-event">
            <ActivityIcon size={12} aria-hidden="true" />
            <span className="tsk-ev-words">
              <b>{who}</b> {r.text}
              {r.one && <span className="tsk-ev-change"><HistoryChange entry={r.one} ctx={ctx} /></span>}
              {!Number.isNaN(r.at) && <span className="tsk-ev-when"> at {formatTime(new Date(r.at))}</span>}
            </span>
          </div>
        );
      })}
      {unread && <CommentsNotLoaded onRetry={onRetry} kept={!!comments?.length} />}
      {loading && <SkeletonBlocks count={2} height={36} />}
      {empty && (
        <div style={{ fontFamily: FONT, fontSize: 13, color: NX.faint, padding: '4px 0 8px' }}>
          {view === 'changes' ? 'No field changes recorded yet.' : view === 'comments' ? 'No comments yet.' : 'No comments or changes yet.'}
        </div>
      )}
    </div>
  );
}
