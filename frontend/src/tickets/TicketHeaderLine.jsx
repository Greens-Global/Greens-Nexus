// The sentence under an open ticket's title (Neil, 12/05/2026): where the
// ticket stands, in words - "Elena replied 1 day ago and is waiting on you.
// Due in 2h." The words are move.js's (`ticketSentence`), the ONE whose-move
// rule the Mine list reads too; this file only draws them:
//   - the strong part in ink, weight 600
//   - the clock words after it: red when late, the live ink while the clock
//     is still running and close, quiet otherwise
//   - a finished ticket in green
// Never a pill, never a colored bar (the 11/17/2026 rule).
import { useEffect, useState } from 'react';
import { Avatar } from '../tasks/components';
import { nextClock } from './ticketMeta';
import { moveReason, ticketSentence } from './move';
import { groundFor } from './faceGround';

/** A clock that ticks once a minute, for words like "2h left". */
export function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** The class the clock words take: late (red), close (live), or none. */
export function clockTone(t, now = Date.now()) {
  const state = nextClock(t, now).state;
  return state === 'overdue' ? 'tks-late' : state === 'at_risk' ? 'tks-now' : '';
}

export function TicketSentence({ ticket, me = '', nameOf, now: given, className = 'tks-state', avatar = true }) {
  const ticking = useMinuteClock();
  const now = given ?? ticking;
  if (!ticket) return null;
  const ctx = { me, now, nameOf };
  const s = ticketSentence(ticket, ctx);
  if (!s.strong && !s.rest) return null;
  // Whose face leads the line: the person the sentence is about, when it is one.
  const who = avatar && s.tone !== 'done' ? moveReason(ticket, ctx).who : '';
  const restTone = s.tone === 'waiting' ? '' : clockTone(ticket, now);
  return (
    <div className={className} data-tone={s.tone} data-testid="ticket-sentence">
      {who && <Avatar email={who} name={nameOf ? nameOf(who) : who} size={20} card={false} ground={groundFor(String(who).toLowerCase())} />}
      <span>
        {s.tone === 'done' ? <span className="tks-ok">{s.strong}</span> : <b>{s.strong}</b>}
        {s.rest && <> <span className={restTone || undefined}>{s.rest}</span></>}
      </span>
    </div>
  );
}

export default TicketSentence;
