// The pieces of the ticket screen's details column (Neil, 12/05/2026): label
// and value rows, hairlines between the parts, no boxes. The drawer decides
// what each field may do (TicketDrawer.jsx holds every permission); these only
// draw.
//
//   ReadCell        a value nobody may change here, drawn as the task sheet's
//                   cell (the rows are its Prop, taskSheet/TaskFields.jsx)
//   DueBlock        the SLA clock: when it is due, how much of the target is
//                   used (ui/ProgressTrack - orange only while the clock is
//                   still running), or "Paused while waiting" and the day the
//                   ticket comes back, changeable
//   RequesterBlock  who asked: photo, name, job title, Teams, their local
//                   time when it is a bad hour, and what else they have open
//   SolvedBefore    a resolved ticket like this one, with Use This Fix
//
// `useTicketContext` reads GET /task-tickets/{id}/context when the API has it
// and stays quiet when it does not (an older server, a 404).
import { useEffect, useState } from 'react';
import { CalendarDays, ChevronRight } from 'lucide-react';
import { api } from '../api';
import { Avatar, DateField } from '../tasks/components';
import PersonActions from '../components/PersonActions';
import LocalTimeHint from '../components/LocalTimeHint';
import ProgressTrack from '../ui/ProgressTrack';
import { formatDate, formatTime, formatWeekday, toDateInputValue } from '../lib/datetime';
import {
  CLOSED_STATES, SLA_TARGET_HOURS, TICKET_STATUS_META, slaPaused, spanWords, ticketNoShort, richToPlain,
} from './ticketMeta';
import { FirstResponseIndicator } from './TicketAtoms';
import { groundFor } from './faceGround';
import { Prop } from '../tasks/taskSheet/TaskFields';

const lower = (s) => String(s || '').trim().toLowerCase();
const asUtc = (iso) => (/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
const msOf = (iso) => (iso ? new Date(asUtc(String(iso))).getTime() : NaN);
const HOUR = 3600000;
export const WAITING_STATES = ['waiting_user', 'waiting_vendor', 'on_hold', 'waiting'];
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** A value to read, in the shape of the cell someone else could change. */
export function ReadCell({ icon: Icon = null, mark = null, testId, style, children }) {
  return (
    <div className="nx-cell" data-testid={testId} style={{ cursor: 'default', background: 'transparent' }}>
      <span className="nx-cell-ic" aria-hidden="true">{mark || (Icon && <Icon size={15} strokeWidth={1.8} />)}</span>
      <span className="nx-cell-tx" style={style}>{children}</span>
    </div>
  );
}

/** The follow-up moment as the day a DateField holds ('' when there is none). */
export const followUpDay = (iso) => (iso ? toDateInputValue(new Date(msOf(iso))) : '');
/** A picked day back to a moment: the same time of day it had, else 9:00 AM. */
export function followUpIso(day, prevIso = '') {
  if (!day) return '';
  const prev = prevIso ? new Date(msOf(prevIso)) : null;
  const [y, m, d] = day.split('-').map(Number);
  const at = new Date(y, m - 1, d, prev && !Number.isNaN(prev.getTime()) ? prev.getHours() : 9, prev && !Number.isNaN(prev.getTime()) ? prev.getMinutes() : 0, 0);
  return at.toISOString();
}
/** "Tuesday, 12/08/2026" */
export const followUpWords = (iso) => {
  const ms = msOf(iso);
  return Number.isNaN(ms) ? '' : `${formatWeekday(new Date(ms))}, ${formatDate(new Date(ms))}`;
};

/** When the resolution is due, in the fewest words: "Today, 6:37 PM". */
function dueWords(t, now) {
  if (t.slaDueAt) {
    const at = new Date(msOf(t.slaDueAt));
    if (Number.isNaN(at.getTime())) return '-';
    const sameDay = at.toDateString() === new Date(now).toDateString();
    return `${sameDay ? 'Today' : formatDate(at)}, ${formatTime(at)}`;
  }
  return t.slaDueOn ? formatDate(t.slaDueOn) : '';
}

/** How much of the SLA target is used. -> { value 0..1, state, caption } | null */
export function slaProgress(t, now = Date.now()) {
  const due = msOf(t.slaDueAt);
  const hours = SLA_TARGET_HOURS[t.priority];
  if (Number.isNaN(due) || !hours) return null;
  const left = due - now;
  const target = `${hours}h target`;
  if (left < 0) return { value: 1, state: 'overdue', caption: `${spanWords(left)} past the ${target}` };
  return { value: 1 - Math.min(1, left / (hours * HOUR)), state: 'live', caption: `${spanWords(left)} left of the ${target}` };
}

/** `now` is the caller's ticking clock (TicketHeaderLine's useMinuteClock). */
export function DueBlock({ t, now, canSetFollowUp = false, onFollowUp = null }) {
  if (CLOSED_STATES.includes(t.status)) return null;
  const paused = slaPaused(t);
  const waiting = WAITING_STATES.includes(t.status);
  const words = dueWords(t, now);
  const p = paused ? null : slaProgress(t, now);
  // "Comes Back" only where the server says when (an older API has no field).
  const knowsFollowUp = waiting && 'followUpAt' in t;
  if (!words && !paused && !knowsFollowUp) return null;
  return (<>
    <Prop label="Due">
      <ReadCell icon={CalendarDays} testId="ticket-sla-due" style={p?.state === 'overdue' ? { color: 'var(--bad-fg)', fontWeight: 600 } : paused ? { color: 'var(--nx-dim)', fontWeight: 500 } : undefined}>
        {paused ? (t.approvalStatus === 'pending' ? 'Paused until approved' : 'Paused while waiting') : (words || '-')}
      </ReadCell>
    </Prop>
    {p && (
      <div className="tks-due">
        <ProgressTrack value={p.value} state={p.state} size="sm" marker label="SLA target used" valueText={p.caption} />
        <div className="tks-due-cap">{p.caption}</div>
      </div>
    )}
    {!paused && <div className="tks-hint-line"><FirstResponseIndicator t={t} /></div>}
    {knowsFollowUp && (
      <Prop label="Comes Back">
        {canSetFollowUp && onFollowUp ? (
          <DateField cell value={followUpDay(t.followUpAt)} noPast placeholder="Pick a Day" title="The day this ticket comes back to Your Move"
            onChange={(day) => onFollowUp(followUpIso(day || '', t.followUpAt))} />
        ) : (
          <ReadCell icon={CalendarDays}>{t.followUpAt ? formatDate(new Date(msOf(t.followUpAt))) : '-'}</ReadCell>
        )}
      </Prop>
    )}
  </>);
}

/** GET /task-tickets/{id}/context, when the server has it. null until (and
 *  unless) it answers. */
export function useTicketContext(ticketId, reloadKey = '') {
  const [ctx, setCtx] = useState(null);
  useEffect(() => {
    let live = true;
    setCtx(null);
    if (!ticketId || typeof api.getTicketContext !== 'function') return undefined;
    Promise.resolve().then(() => api.getTicketContext(ticketId))
      .then((r) => { if (live && r && typeof r === 'object' && !Array.isArray(r)) setCtx(r); })
      .catch(() => { /* an older server, or not this person's to see: no lines */ });
    return () => { live = false; };
  }, [ticketId, reloadKey]);
  return ctx;
}

/** The requester's row in the Nexus People list (job title), read from the
 *  list every picker already loads. */
function useDirectoryRow(email) {
  const [row, setRow] = useState(null);
  useEffect(() => {
    let live = true;
    setRow(null);
    if (!email) return undefined;
    Promise.resolve().then(() => api.getPeopleDirectory(true))
      .then((rows) => { if (live) setRow((Array.isArray(rows) ? rows : []).find((r) => lower(r?.email) === lower(email)) || null); })
      .catch(() => { /* no list, no title */ });
    return () => { live = false; };
  }, [email]);
  return row;
}

const openTicket = (id) => window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } }));

// `history`: the requester's tickets of the last year the list already holds
// (the drawer filters them - nothing new is asked of the server). The year
// line opens them in place, newest first; without any it stays plain words.
const HISTORY_SHOWN = 8;

export function RequesterBlock({ t, nameOf, personById, myEmail = '', context = null, onOpenTicket = openTicket, extra = null, history = [] }) {
  const email = t.requesterId || '';
  const row = useDirectoryRow(email);
  const [showYear, setShowYear] = useState(false);
  if (!email) return <div className="tks-plain" style={{ color: 'var(--nx-faint)' }}>No requester</div>;
  const name = nameOf(email) || email;
  const known = personById.has(lower(email));
  const mine = lower(email) === lower(myEmail);
  const others = (context?.otherOpen || []).filter((o) => o && o.id !== t.id);
  const year = Number(context?.yearCount) || 0;
  const first = firstName(name);
  return (
    <div data-testid="ticket-requester">
      <div className="tks-who2">
        <Avatar email={email} name={name} size={40} ground={groundFor(String(email || name || '').toLowerCase())} />
        <div className="tks-who2-words">
          <div className="tks-who2-name" title={name}>{name}</div>
          {row?.title && <div className="tks-who2-role">{row.title}</div>}
        </div>
        <PersonActions email={email} name={name} known={known} external={!!personById.get(lower(email))?.external} myEmail={myEmail} size="sm" />
      </div>
      {extra}
      <LocalTimeHint emails={email} me={myEmail} style={{ marginTop: 8 }} />
      {!mine && others.length > 0 && (
        <div className="tks-dl">
          <b>{others.length} other {others.length === 1 ? 'ticket' : 'tickets'} open with {first || 'them'}</b>
          {/* One to a line: a subject is long, and a list reads faster than a run-on. */}
          {others.slice(0, 3).map((o) => (
            <button key={o.id} type="button" className="tks-dl-row" onClick={() => onOpenTicket(o.id)} title={`Open ${ticketNoShort(o.code) || 'this ticket'}`}>{o.subject || ticketNoShort(o.code) || 'Ticket'}</button>
          ))}
          {others.length > 3 && <div>and {others.length - 3} more</div>}
        </div>
      )}
      {!mine && year > 1 && (
        <div className="tks-dl" data-testid="ticket-requester-year">
          {history.length > 0 ? (
            <button type="button" aria-expanded={showYear} onClick={() => setShowYear((o) => !o)}
              title={showYear ? 'Hide them' : `See ${first ? `${first}'s` : 'their'} other tickets from the last year`}>
              {year} tickets from {first || 'them'} this year
            </button>
          ) : <>{year} tickets from {first || 'them'} this year.</>}
          {showYear && history.slice(0, HISTORY_SHOWN).map((o) => (
            <div key={o.id} className="tks-dl-pair">
              <button type="button" onClick={() => onOpenTicket(o.id)} title={`Open ${ticketNoShort(o.code) || 'this ticket'}: ${o.subject || ''}`}>{o.subject || ticketNoShort(o.code) || 'Ticket'}</button>
              <span>{TICKET_STATUS_META[o.status]?.label || 'Open'}, {formatDate(o.createdAt)}</span>
            </div>
          ))}
          {showYear && history.length > HISTORY_SHOWN && <div>and {history.length - HISTORY_SHOWN} more</div>}
        </div>
      )}
    </div>
  );
}

export function MoreToggle({ open, onToggle, controls }) {
  return (
    <button type="button" className="tks-more" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      More Details <ChevronRight size={14} aria-hidden="true" />
    </button>
  );
}

/** A resolved ticket like this one. `onUse(noteText)` puts its fix in the
 *  reply box, in Resolve mode, for editing - it never sends. */
export function SolvedBefore({ solved, nameOf, onUse = null, onOpenTicket = openTicket }) {
  if (!solved || !solved.id) return null;
  const note = richToPlain(solved.resolutionNote || '');
  const by = solved.resolvedByName || (solved.resolvedById ? (nameOf(solved.resolvedById) || solved.resolvedById) : '');
  const when = solved.resolvedAt ? formatDate(new Date(msOf(solved.resolvedAt))) : '';
  const line = [ticketNoShort(solved.code), when ? `resolved ${when}` : 'resolved'].filter(Boolean).join(', ') + (by ? ` by ${by}` : '');
  return (
    <div data-testid="ticket-solved-before">
      <div className="tks-solved-title">Solved Before</div>
      <div className="tks-solved-subject">{solved.subject || 'A ticket like this one'}</div>
      <div className="tks-dl" style={{ marginTop: 2 }}>
        <button type="button" onClick={() => onOpenTicket(solved.id)} title="Open that ticket">{line}</button>
      </div>
      {note && <p className="tks-solved-note">{note}</p>}
      {note && onUse && <button type="button" className="tks-textlink" onClick={() => onUse(note)}>Use This Fix</button>}
    </div>
  );
}
