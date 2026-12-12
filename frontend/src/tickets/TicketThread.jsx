// The ticket's conversation on a computer (Neil, 12/05/2026). One thread, top
// to bottom:
//   - the request itself is the first message (the description, its pictures)
//   - a day line between days - never a date on every message
//   - an assignment, a status or a priority change is one quiet line in the
//     thread, read from the ticket's Activity (the same rows the Activity list
//     shows - never a second log)
//   - "New since you last looked" before the first message from somebody else
//     that is newer than `seenAt`, and only when `seenAt` is known
// No boxes, no tinted notes, no pills: an internal note says so in words on
// its own top line. The reply box is not here - see TicketComposer.jsx.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, Lock, RefreshCw, Signal, UserPlus, X, Zap } from 'lucide-react';
import { api } from '../api';
import { useTasks } from '../tasks/TasksContext';
import { richBodyHtml } from '../tasks/lib';
import { PRIORITY_META } from '../tasks/theme';
import { Avatar, useImageZoom } from '../tasks/components';
import { SkeletonBlocks } from '../components/AsyncState';
import { dialog as appDialog } from '../ui/dialog';
import { formatDate, formatTime, formatWeekday } from '../lib/datetime';
import { hasRichText } from './ticketViewShared';
import { groundFor } from './faceGround';

const lower = (s) => String(s || '').trim().toLowerCase();
const asUtc = (iso) => (/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
const msOf = (iso) => (iso ? new Date(asUtc(String(iso))).getTime() : NaN);
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

/** "Today", "Yesterday" or "Thursday, 12/03/2026". */
export function dayLabel(ms, now = Date.now()) {
  if (Number.isNaN(ms)) return '';
  if (dayKey(ms) === dayKey(now)) return 'Today';
  if (dayKey(ms) === dayKey(now - 86400000)) return 'Yesterday';
  return `${formatWeekday(new Date(ms))}, ${formatDate(new Date(ms))}`;
}

// The Activity rows that belong in the conversation, each as one line. The
// rest (field corrections, attachments, links) stay in the Activity list
// under More Details. -> { Icon, text } or null.
const EVENT_TYPES = new Set(['assigned', 'auto_assigned', 'status_changed', 'priority_changed', 'escalated', 'approved', 'rejected']);
export function eventLine(a, { me = '', nameOf = (e) => e } = {}) {
  if (!a || !EVENT_TYPES.has(a.type)) return null;
  const mine = (email) => !!me && lower(email) === lower(me);
  const actor = mine(a.actorId) ? 'You' : (nameOf(a.actorId) || a.actorId || 'Someone');
  const detail = String(a.detail || '');
  if (a.type === 'auto_assigned') return { Icon: Zap, text: detail };
  if (a.type === 'assigned') {
    const m = /^assigned to (\S+?)(?: by (\S+))?$/.exec(detail);
    const to = m ? m[1] : '';
    if (!to || to === 'nobody') return { Icon: UserPlus, text: `${actor} unassigned this` };
    if (lower(to) === lower(a.actorId)) return { Icon: UserPlus, text: `${actor} took this` };
    return { Icon: UserPlus, text: `${actor} assigned this to ${mine(to) ? 'you' : (nameOf(to) || to)}` };
  }
  if (a.type === 'priority_changed') {
    const m = /^set priority to (\S+)$/.exec(detail);
    return { Icon: Signal, text: m ? `${actor} set the priority to ${PRIORITY_META[m[1]]?.label || m[1]}` : `${actor} ${detail}` };
  }
  if (a.type === 'escalated') return { Icon: ArrowUp, text: `${actor} escalated this to the department head` };
  if (a.type === 'approved' || a.type === 'rejected') return { Icon: Check, text: `${actor} ${detail}` };
  return { Icon: RefreshCw, text: `${actor} ${detail}` };
}

/** The thread's rows in order: the request, then comments and events by time,
 *  with a day line wherever the day changes and the New line where it
 *  belongs. Exported for the tests. */
export function buildThread({ ticket, description, comments, activity, seenAt, me, nameOf, now = Date.now() }) {
  const rows = [];
  const born = msOf(ticket.createdAt);
  const items = [];
  for (const c of comments || []) {
    items.push({ kind: 'msg', id: `c:${c.id}`, comment: c, authorId: c.authorId, at: msOf(c.createdAt), html: c.body, internal: !!c.internal });
  }
  for (const a of activity || []) {
    const line = eventLine(a, { me, nameOf });
    if (line) items.push({ kind: 'event', id: `a:${a.id}`, at: msOf(a.at), ...line });
  }
  // By time; a row with no readable time keeps the order the server gave it.
  items.forEach((it, i) => { it.i = i; });
  items.sort((x, y) => {
    const a = Number.isNaN(x.at) ? Infinity : x.at; const b = Number.isNaN(y.at) ? Infinity : y.at;
    return a - b || x.i - y.i;
  });
  const all = [{ kind: 'msg', id: 'request', request: true, authorId: ticket.requesterId || ticket.createdById || '', at: born, html: description }, ...items];
  const seen = seenAt ? msOf(seenAt) : NaN;
  let lastDay = null;
  let marked = false;
  for (const it of all) {
    const isNew = !marked && !Number.isNaN(seen) && it.kind === 'msg' && !it.request
      && lower(it.authorId) !== lower(me) && !Number.isNaN(it.at) && it.at > seen;
    const day = Number.isNaN(it.at) ? lastDay : dayKey(it.at);
    const dayChanged = day !== lastDay && !Number.isNaN(it.at);
    if (isNew) {
      marked = true;
      rows.push({ kind: 'day', id: `new:${it.id}`, isNew: true, label: dayChanged ? `New since you last looked · ${dayLabel(it.at, now)}` : 'New since you last looked' });
    } else if (dayChanged) {
      rows.push({ kind: 'day', id: `day:${it.id}`, label: dayLabel(it.at, now) });
    }
    if (dayChanged) lastDay = day;
    rows.push(it);
  }
  return rows;
}

export function TicketThread({
  ticket, description, nameOf, myEmail = '', canDelete = false, seenAt, reloadKey = 0,
  lead = null, requestExtra = null, after = null, tail = null, children = null,
}) {
  const ticketId = ticket.id;
  const [comments, setComments] = useState(null);
  const [activity, setActivity] = useState([]);
  const { reloadTickets } = useTasks();
  const [zoomImage, zoomViewer] = useImageZoom();
  const shownFor = useRef(null);
  // A failed re-read of the SAME ticket keeps the thread on screen; a first
  // read that fails shows the request alone.
  const reload = () => Promise.resolve().then(() => api.getTicketComments(ticketId))
    .then((list) => { shownFor.current = ticketId; setComments(Array.isArray(list) ? list : []); })
    .catch(() => setComments((r) => (r && shownFor.current === ticketId ? r : [])));
  // The ticket row is live (a ticket ping refetches it - TasksContext), so a
  // reply from someone else moves lastCommentAt and the thread re-reads itself.
  useEffect(() => { reload(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [ticketId, reloadKey, ticket.lastCommentAt]);
  // The quiet event lines: the Activity rows, re-read whenever the ticket moves.
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getTicketActivity(ticketId))
      .then((rows) => { if (live) setActivity(Array.isArray(rows) ? rows : []); })
      .catch(() => { /* the conversation reads fine without them */ });
    return () => { live = false; };
  }, [ticketId, reloadKey, ticket.modifiedAt, ticket.status, ticket.assigneeId, ticket.priority]);

  const del = async (c) => {
    const ok = await appDialog.confirm(`Delete this ${c.internal ? 'internal note' : 'comment'}? It cannot be brought back. Pictures it showed are kept with the ticket's records.`,
      { title: c.internal ? 'Delete Internal Note' : 'Delete Comment', confirmText: 'Delete', danger: true });
    if (!ok) return;
    try { await api.deleteTicketComment(c.id); }
    catch (e) { appDialog.alert(`Could not delete it: ${e?.message || e}`, { title: 'Not Deleted' }); return; }
    await Promise.all([reload(), reloadTickets?.()]);
  };

  const rows = useMemo(() => buildThread({ ticket, description, comments, activity, seenAt, me: myEmail, nameOf }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ticket.id, ticket.createdAt, ticket.requesterId, description, comments, activity, seenAt, myEmail]);

  // Lands on the New line when there is one, else on the newest message.
  // After that the end stays in view while the person is AT the end (a new
  // message, the quiet event line a save leaves, the line after Send and
  // Wait); someone reading further up is left where they are. Their own send
  // (`reloadKey`) always brings the end back.
  const boxRef = useRef(null);
  const newRef = useRef(null);
  const landed = useRef(false);
  const atEnd = useRef(true);
  const sentKey = useRef(reloadKey);
  const onScroll = () => {
    const box = boxRef.current;
    if (box) atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  };
  const count = comments ? comments.length : -1;
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || count < 0) return;
    const sent = sentKey.current !== reloadKey;
    sentKey.current = reloadKey;
    if (!landed.current && newRef.current?.scrollIntoView) {
      newRef.current.scrollIntoView({ block: 'center' });
      atEnd.current = false;
    } else if (!landed.current || sent || atEnd.current) {
      box.scrollTop = box.scrollHeight;
      atEnd.current = true;
    }
    landed.current = true;
  }, [count, rows.length, reloadKey, !!after, !!tail]);   // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="tks-msgs nx-scroll" ref={boxRef} onScroll={onScroll} data-testid="ticket-thread">
      {zoomViewer}
      {lead && <div className="tks-lead">{lead}</div>}
      {rows.map((r) => {
        if (r.kind === 'day') {
          return <div key={r.id} ref={r.isNew ? newRef : undefined} className={`tks-day${r.isNew ? ' is-new' : ''}`} role="separator">{r.label}</div>;
        }
        if (r.kind === 'event') {
          return (
            <div key={r.id} className="tks-ev">
              <r.Icon size={13} aria-hidden="true" />
              <span>{r.text}{Number.isNaN(r.at) ? '' : ` at ${formatTime(new Date(r.at))}`}</span>
            </div>
          );
        }
        const name = r.authorId ? (nameOf(r.authorId) || r.authorId) : 'Someone';
        return (
          <div key={r.id} className={`tks-msg${r.internal ? ' is-note' : ''}`} data-request={r.request ? '' : undefined}>
            <Avatar email={r.authorId} name={name} size={32} ground={groundFor(String(r.authorId || name || '').toLowerCase())} />
            <div style={{ minWidth: 0 }}>
              <div className="tks-msg-top">
                <span className="tks-who">{name}</span>
                {!Number.isNaN(r.at) && <span className="tks-when">{formatTime(new Date(r.at))}</span>}
                {r.internal && <span className="tks-note-mark"><Lock size={11} aria-hidden="true" />Internal note, only the desk sees it</span>}
                {r.comment && canDelete && (
                  <button type="button" className="tks-msg-x" onClick={() => del(r.comment)} title="Delete" aria-label="Delete comment"><X size={13} /></button>
                )}
              </div>
              {r.request && children ? children : (<>
                {hasRichText(r.html)
                  // richBodyHtml sanitizes, and wraps a plain-text body in paragraphs.
                  ? <div className="tks-msg-body nx-rich-body" onClick={zoomImage} dangerouslySetInnerHTML={{ __html: richBodyHtml(r.html, nameOf) }} />
                  : r.request && <div className="tks-msg-body" style={{ color: 'var(--nx-faint)' }}>No description.</div>}
                {r.request && (ticket.images || []).length > 0 && (
                  <div className="tks-shots">
                    {ticket.images.map((url, i) => (
                      <a key={i} href={url} target="_blank" rel="noreferrer" title="Open full size"><img src={url} alt={`Screenshot ${i + 1}`} /></a>
                    ))}
                  </div>
                )}
                {r.request && requestExtra}
              </>)}
            </div>
          </div>
        );
      })}
      {comments === null ? <div style={{ paddingLeft: 46 }}><SkeletonBlocks count={2} height={40} /></div>
        : comments.length === 0 && !after && <div className="tks-empty">No comments yet.</div>}
      {after}
      {tail}
    </div>
  );
}

export default TicketThread;
