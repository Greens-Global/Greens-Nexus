// The whose-move list (Neil, 12/05/2026, plan
// https://claude.ai/artifact/CRsnsLqUareskwDQJKTinx).
//
// Mine and Unassigned are read as PEOPLE AND SENTENCES, not a table: who is
// waiting leads the row (their face), then the ticket's name, then why it
// stands where it does in that person's own words, then the one clock
// (nextClock's wording, through move.js). Mine is grouped by whose move it is
// - Your Move, In Progress, Waiting - and the sentence over the list is the
// summary AND the filter (its phrases narrow the list to one group).
//
// The 11/17/2026 look: no card, no pill, no colored bar. Rows are parted by
// hairlines; a state is words in the row's own line (red only when late);
// the row under the pointer or the keyboard gets a soft wash and three quiet
// buttons. Every style that needs :hover lives in style.css ("Tickets: whose
// move"); sizes are the type scale's.
//
// This file draws; the rule and every word come from move.js, so the list
// and the open ticket can never disagree.
import { memo, useEffect, useRef } from 'react';
import { Reply, Hourglass, Check, UserPlus } from 'lucide-react';
import { NX, FONT, PRIORITY_META } from '../tasks/theme';
import { FS } from '../lib/typeScale';
import { SECTION_RULE, SECTION_TITLE } from '../lib/sectionLook';
import Face from './Face';
import { CLOSED_STATES, TICKET_TYPE_META, ticketNoShort } from './ticketMeta';
import { MOVES, MOVE_LABEL, MOVE_HINT, moveReason, moveClock, isUnread } from './move';

const TONE = {
  // Red carries it; a heavy weight on every late row shouted (12/12/2026).
  late: { color: NX.redInk, fontWeight: 550 },
  soon: { color: NX.ink, fontWeight: 600 },
  quiet: { color: NX.dim, fontWeight: 500 },
};
const plural = (n, one, many) => (n === 1 ? one : many);
const first = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** "#7 · Bug Report · High" - the priority only when it changes the order of
 *  the day (Urgent in red, High in ink); Medium and Low are not said. */
function MetaLine({ t }) {
  const type = TICKET_TYPE_META[t.type]?.label || '';
  const pr = t.priority === 'urgent' || t.priority === 'high' ? PRIORITY_META[t.priority]?.label : '';
  return (
    <>
      {ticketNoShort(t.code)}
      {type ? ` · ${type}` : ''}
      {pr && <> · <span style={{ fontWeight: 600, color: t.priority === 'urgent' ? NX.redInk : NX.ink }}>{pr}</span></>}
    </>
  );
}

/** One ticket. `actions` are the quiet buttons that come up under the pointer
 *  or the keyboard; `trailing` is drawn always (Take It, Assign, Nudge). */
export function MoveRow({ t, ctx, focused = false, open = false, compact = false, mobile = false, onOpen, onHighlight, actions = null, trailing = null }) {
  const nameOf = ctx.nameOf || (() => '');
  const r = moveReason(t, ctx);
  const clock = moveClock(t, ctx);
  const unread = isUnread(t, ctx);
  const who = r.who ? (nameOf(r.who) || r.who) : '';
  const requester = nameOf(t.requesterId) || t.requesterId || '';
  const size = mobile ? 36 : 30;
  const reason = (
    <>
      {who && <b style={{ fontWeight: 600, color: NX.ink }}>{who}</b>}{who ? ' ' : ''}
      <span style={{ color: NX.dim }}>{r.lead}</span>
      {r.text ? <> · {r.text}</> : null}
    </>
  );
  const clockWords = clock.label
    ? <span title={clock.title || undefined} style={{ ...TONE[clock.tone], fontVariantNumeric: 'tabular-nums' }}>{clock.label}</span>
    : null;
  return (
    <div className={`tk-move-row${mobile ? ' is-phone' : ''}${compact ? ' is-compact' : ''}`} data-move-id={t.id}
      data-focused={focused ? 'true' : undefined} data-open={open ? 'true' : undefined} data-unread={unread ? 'true' : undefined}>
      <span aria-hidden="true" className="tk-move-dot" style={{ background: unread ? NX.primary : 'transparent' }} />
      <Face email={t.requesterId} name={requester} size={size} />
      <div style={{ minWidth: 0 }}>
        {/* The row's one way in: the title is the button, stretched over the
            whole row (style.css), so the buttons at its end stay real buttons. */}
        <button type="button" className="tk-move-open" onClick={() => onOpen?.(t.id)} onFocus={() => onHighlight?.(t.id)}
          style={{ fontFamily: FONT, fontSize: mobile ? FS.title : FS.read, fontWeight: unread ? 650 : 550, color: NX.ink }}>
          {unread && <span className="nx-sr">New. </span>}{t.subject || 'Untitled Ticket'}
        </button>
        <div className="tk-move-why" style={{ fontSize: compact ? FS.label : FS.body, color: NX.faint }}>{reason}</div>
        {mobile && (
          <div style={{ fontSize: FS.body, marginTop: 5, color: NX.faint }}>
            {clockWords}{clockWords ? ' · ' : ''}<MetaLine t={t} />
          </div>
        )}
        {mobile && trailing && <div className="tk-move-trail" style={{ marginTop: 10 }}>{trailing}</div>}
      </div>
      {!mobile && (
        <div className="tk-move-end">
          {actions && <div className="tk-move-qa">{actions}</div>}
          {(clockWords || !compact) && (
            <div style={{ textAlign: 'right' }}>
              {clockWords && <div style={{ fontSize: compact ? FS.label : FS.body }}>{clockWords}</div>}
              {!compact && <div style={{ fontSize: FS.label, color: NX.faint, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}><MetaLine t={t} /></div>}
            </div>
          )}
          {trailing && <div className="tk-move-trail">{trailing}</div>}
        </div>
      )}
    </div>
  );
}

/** A round, quiet row button (Reply, Send and Wait, Resolve). */
export function RowAction({ label, Icon, onClick }) {
  return (
    <button type="button" className="tk-move-ib" title={label} aria-label={label}
      onClick={(e) => { e.stopPropagation(); onClick?.(); }}>
      <Icon size={15} />
    </button>
  );
}

/** A named row button (Take It, Assign, Nudge Priya). */
export function RowButton({ children, primary = false, onClick, innerRef = null, ...rest }) {
  return (
    <button type="button" ref={innerRef} className={`tk-move-btn${primary ? ' is-primary' : ''}`}
      onClick={(e) => { e.stopPropagation(); onClick?.(e); }} style={{ fontFamily: FONT, fontSize: FS.body }} {...rest}>
      {children}
    </button>
  );
}

/** A titled run of rows: "Your Move 4 ... most urgent first". Tasks Home's
 *  section look (lib/sectionLook, 12/12/2026): the title a step up from the
 *  rows, the darker rule under it, room between groups. The side pane and the
 *  phone keep the row size - their sentence over the list is already at
 *  section size. */
export function MoveSection({ label, count, hint = '', small = false, children }) {
  return (
    <section aria-label={`${label}, ${count}`} className={`tk-move-sec${small ? ' is-small' : ''}`}>
      <h3 className="tk-move-head" style={{ fontSize: small ? FS.title : SECTION_TITLE, fontWeight: small ? 650 : 700, borderBottom: SECTION_RULE }}>
        {label}
        <span style={{ fontWeight: 500, color: NX.faint, fontSize: FS.body, fontVariantNumeric: 'tabular-nums' }}>{count}</span>
        {hint && <em style={{ fontSize: FS.label }}>{hint}</em>}
      </h3>
      {children}
    </section>
  );
}

/** The sentence over a list: one line at page size, one quieter line under
 *  it. The under-line may hold phrases that are buttons. */
export function Say({ lead, children = null, compact = false }) {
  return (
    <div className="tk-move-say">
      <h2 style={{ margin: 0, fontSize: compact ? FS.section : FS.page, lineHeight: 1.25, fontWeight: 700, letterSpacing: '-0.022em', color: NX.ink, textWrap: 'balance' }}>{lead}</h2>
      {children && <p style={{ margin: '4px 0 0', fontSize: compact ? FS.body : FS.read, lineHeight: 1.5, color: NX.dim }}>{children}</p>}
    </div>
  );
}

// The rows as the two lists draw them. Memoized: a letter typed in the search
// box, or the highlight moving, redraws the rows that changed and not all of
// them - so every prop here is the ticket, a flag or a stable callback.
const MineRow = memo(function MineRow({ t, act, nudge, compact, mobile, onOpen, onNudge, ...row }) {
  const nameOf = row.ctx.nameOf || (() => '');
  // Finished already, and the requester wrote again: it is owed a reply, not a second Resolve.
  const finished = CLOSED_STATES.includes(t.status);
  return (
    <MoveRow t={t} compact={compact} mobile={mobile} onOpen={onOpen} {...row}
      actions={act && !mobile && !compact ? (
        <>
          <RowAction label="Reply" Icon={Reply} onClick={() => onOpen?.(t.id, 'reply')} />
          {!finished && <RowAction label="Send and Wait" Icon={Hourglass} onClick={() => onOpen?.(t.id, 'wait')} />}
          {!finished && <RowAction label="Resolve" Icon={Check} onClick={() => onOpen?.(t.id, 'resolve')} />}
        </>
      ) : null}
      trailing={nudge && !compact ? (
        <RowButton onClick={() => onNudge(t)}>Nudge {first(nameOf(t.requesterId)) || 'Them'}</RowButton>
      ) : null} />
  );
});

const OwnerlessRow = memo(function OwnerlessRow({ t, assignable, compact, onTake, onAssign, ...row }) {
  return (
    <MoveRow t={t} compact={compact} {...row}
      trailing={assignable && !compact ? (
        <>
          <RowButton onClick={(e) => onAssign?.(t, e.currentTarget)} aria-haspopup="dialog"><UserPlus size={14} />Assign</RowButton>
          <RowButton primary onClick={() => onTake?.(t)}>Take It</RowButton>
        </>
      ) : null} />
  );
});

function Phrase({ on, onClick, children }) {
  return <button type="button" className="tk-move-phrase" aria-pressed={on} onClick={onClick} style={{ fontFamily: FONT }}>{children}</button>;
}

/** Mine, in a sentence. `only` is the group the list is narrowed to. */
export function MineSay({ summary, only = null, onOnly, compact = false }) {
  const { yours, overdue, progress, waiting } = summary;
  const lead = yours
    ? `${yours} ${plural(yours, 'ticket needs', 'tickets need')} you now.`
    : 'Nothing needs you right now.';
  const more = yours ? ' more' : '';
  const toggle = (m) => () => onOnly?.(only === m ? null : m);
  const inProgress = progress > 0 && (
    <Phrase on={only === 'progress'} onClick={toggle('progress')}>{progress}{more} {plural(progress, 'is', 'are')} in progress</Phrase>
  );
  const parked = waiting > 0 && (
    <Phrase on={only === 'waiting'} onClick={toggle('waiting')}>{waiting} {plural(waiting, 'is', 'are')} waiting on someone else</Phrase>
  );
  if (!overdue && !inProgress && !parked) return <Say lead={lead} compact={compact} />;
  return (
    <Say lead={lead} compact={compact}>
      {overdue > 0 && (
        <span style={{ color: NX.redInk, fontWeight: 600 }}>
          {overdue === yours && yours > 1 ? 'All of them are overdue.' : `${overdue} ${plural(overdue, 'is', 'are')} overdue.`}{' '}
        </span>
      )}
      {inProgress}{inProgress && parked ? ' and ' : ''}{parked}{(inProgress || parked) ? '.' : ''}
      {only && <>{' '}<Phrase on={false} onClick={() => onOnly?.(null)}>Show all</Phrase></>}
    </Say>
  );
}

/** Unassigned, in a sentence. */
export function OwnerlessSay({ summary, compact = false }) {
  const { count, overdue, urgent, oldest } = summary;
  const lead = `${count} ${plural(count, 'ticket has', 'tickets have')} no owner.`;
  const late = overdue > 0 ? `${overdue} ${plural(overdue, 'is', 'are')} overdue` : urgent > 0 ? `${urgent} ${plural(urgent, 'is', 'are')} urgent` : '';
  return (
    <Say lead={lead} compact={compact}>
      {late && <span style={{ color: NX.redInk, fontWeight: 600 }}>{late}.{' '}</span>}
      {oldest ? `The oldest has waited ${oldest}.` : ''}
    </Say>
  );
}

const KEYS = [['↑ ↓', 'Move'], ['Enter', 'Open'], ['R', 'Reply'], ['E', 'Resolve'], ['?', 'All Keys']];
const OWNERLESS_KEYS = [['↑ ↓', 'Move'], ['Enter', 'Open'], ['T', 'Take It'], ['A', 'Assign'], ['?', 'All Keys']];

/** The line under a list: what was done this week on the left, the keys on
 *  the right (a computer only - a phone has no keyboard to hint at). */
export function MoveFoot({ words = '', onWords = null, keys = false, onKeys = null, ownerless = false }) {
  if (!words && !keys) return null;
  return (
    <div className="tk-move-foot" style={{ fontSize: FS.label, color: NX.faint }}>
      {/* The week in one quiet line; where Reports is on screen it opens them
          for this person. */}
      {words && onWords
        ? <button type="button" className="tk-move-week" onClick={onWords} title="Open Reports for your tickets" style={{ fontFamily: FONT, fontSize: FS.label }}>{words}</button>
        : <span>{words}</span>}
      {keys && (
        <button type="button" className="tk-move-keys" onClick={onKeys || undefined} aria-label="Keyboard shortcuts" style={{ fontFamily: FONT, fontSize: FS.label }}>
          {(ownerless ? OWNERLESS_KEYS : KEYS).map(([k, label]) => <span key={k}><kbd>{k}</kbd> {label}</span>)}
        </button>
      )}
    </div>
  );
}

/** Keeps the keyboard's row in sight as ↑ ↓ walk the list. */
function useRowInView(focusedId) {
  const ref = useRef(null);
  useEffect(() => {
    if (!focusedId || !ref.current) return;
    const el = ref.current.querySelector(`[data-move-id="${CSS.escape(String(focusedId))}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [focusedId]);
  return ref;
}

/**
 * Mine, grouped by whose move it is.
 *   groups   - move.js groupByMove(...)        summary - moveSummary(groups)
 *   only     - one group, or null for all three
 *   canAct   - (ticket) => may this person work it (reply, wait, resolve)
 *   onOpen(id, mode) - mode: undefined | 'reply' | 'wait' | 'resolve'
 *   onNudge(ticket)  - a waiting ticket whose day came: write the nudge
 */
export default function MoveList({
  groups, summary, ctx, only = null, onOnly, focusedId = null, openId = null, compact = false, mobile = false,
  onOpen, onHighlight, onNudge, canAct = () => true, foot = '', onFoot = null, onKeys = null,
}) {
  const ref = useRowInView(focusedId);
  const shown = MOVES.filter((m) => (!only || m === only) && groups[m].length > 0);
  return (
    <div ref={ref} className={`tk-move${mobile ? ' is-phone' : ''}`} data-testid="ticket-moves" style={{ fontFamily: FONT, color: NX.ink }}>
      <MineSay summary={summary} only={only} onOnly={onOnly} compact={compact || mobile} />
      {shown.map((m) => (
        <MoveSection key={m} label={MOVE_LABEL[m]} count={groups[m].length} hint={mobile ? '' : MOVE_HINT[m]} small={compact || mobile}>
          {groups[m].slice(0, 200).map((t) => {
            const act = canAct(t);
            return (
              <MineRow key={t.id} t={t} ctx={ctx} focused={focusedId === t.id} open={openId === t.id} compact={compact} mobile={mobile}
                onOpen={onOpen} onHighlight={onHighlight} onNudge={onNudge}
                act={act} nudge={m === 'yours' && act && t.status === 'waiting_user' && !!onNudge} />
            );
          })}
          {groups[m].length > 200 && <div style={{ padding: '8px 0', fontSize: FS.label, color: NX.faint }}>+ {groups[m].length - 200} more - search to narrow down</div>}
        </MoveSection>
      ))}
      <MoveFoot words={foot} onWords={onFoot} keys={!mobile && !compact} onKeys={onKeys} />
    </div>
  );
}

/**
 * Unassigned: the tickets nobody owns yet, most urgent first, each with the
 * two ways to give it one - Take It (yours, at once, with Undo) and Assign
 * (the picker that shows who is carrying what).
 *   canAssign(ticket) - may this person give it an owner
 *   onTake(ticket)    onAssign(ticket, buttonElement)
 */
export function OwnerlessList({
  rows, summary, ctx, focusedId = null, openId = null, compact = false, mobile = false,
  onOpen, onHighlight, canAssign = () => true, onTake, onAssign, onKeys = null,
}) {
  const ref = useRowInView(focusedId);
  return (
    <div ref={ref} className={`tk-move${mobile ? ' is-phone' : ''}`} data-testid="ticket-ownerless" style={{ fontFamily: FONT, color: NX.ink }}>
      <OwnerlessSay summary={summary} compact={compact || mobile} />
      <MoveSection label="Unassigned" count={rows.length} hint={mobile ? '' : 'most urgent first'} small={compact || mobile}>
        {rows.slice(0, 200).map((t) => (
          <OwnerlessRow key={t.id} t={t} ctx={ctx} focused={focusedId === t.id} open={openId === t.id} compact={compact} mobile={mobile}
            onOpen={onOpen} onHighlight={onHighlight} assignable={canAssign(t)} onTake={onTake} onAssign={onAssign} />
        ))}
        {rows.length > 200 && <div style={{ padding: '8px 0', fontSize: FS.label, color: NX.faint }}>+ {rows.length - 200} more - search to narrow down</div>}
      </MoveSection>
      <MoveFoot keys={!mobile && !compact} onKeys={onKeys} ownerless />
    </div>
  );
}
