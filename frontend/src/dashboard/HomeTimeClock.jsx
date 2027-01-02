// The Time Clock card on Home (Neil, 12/04/2026: "Most people interact with
// clocking in and clocking out directly from their Home Screen ... make it a
// full width widget on mobile and a regular widget on the web app"). The
// "Clocked Out >" chip in the greeting only opened the Time Clock; this card
// IS the punch: the state, today's hours, the shift, and Punch In / Start
// Break / End Break / Punch Out as real buttons. The Time Clock module stays
// where it is for everything else ("Open Time Clock").
//
// It runs the SAME flow as the Punch tile and My Time (usePunchClock): the
// screen share, the monitoring notice, the beginning / end of day messages,
// the break reason, the location fix and the durable punch - a tap here IS a
// punch, never a lighter copy.
//
// Fixed on Home, never a grid widget (Neil, 12/04/2026: "don't make it
// removable") - a phone has it under the greeting, a computer first in the
// right column. While it is on screen it claims the time clock surface, so
// the phone's floating timer steps aside (Neil: the same hours twice).
import { useEffect } from 'react';
import { ChevronRight, Coffee, Play, Square } from 'lucide-react';
import { usePunchClock } from './essentials/usePunchClock.jsx';
import ShiftTrack from '../components/ShiftTrack';
import { claimTimeclockSurface } from '../lib/timeclockStore';
import { useRole } from '../contexts/RoleContext';
import { WORD, TONE, punchButtons, punchDuration, punchDetail } from './homeTimeClockModel.js';

const ICON = { in: Play, out: Square, break_start: Coffee, break_end: Play };
const DOT = { in: 'up', break: 'break', out: 'off' };
const openTimeClock = () => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'timeclock' } }));

function Frame({ children, busy = false }) {
  return (
    <section className="dk-card dk-tc dk-rise" style={{ '--i': 1 }} aria-label="Time Clock" aria-busy={busy || undefined}>
      <div className="dk-pane-head">
        Time Clock
        <button type="button" className="dk-tc-open" onClick={openTimeClock}>Open Time Clock <ChevronRight size={14} aria-hidden="true" /></button>
      </div>
      <div className="dk-tc-body">{children}</div>
    </section>
  );
}

// While the card shows a live state, the floating timer has nothing to add.
function useClaim(on) {
  useEffect(() => (on ? claimTimeclockSurface() : undefined), [on]);
}

export default function HomeTimeClock() {
  const { timeTrackingExempt } = useRole() || {};
  const { status, vm, now, busy, busyLabel, note, saved, act, modals } = usePunchClock();
  const live = !!status && !status.error && !vm.exempt;
  useClaim(live);

  // Not time-tracked: no card (remembered, so it never flashes while the
  // status loads - lib/timeTracking).
  if (vm.exempt || (!status && timeTrackingExempt)) return null;
  if (!status) {
    return (
      <Frame busy>
        <span className="nx-skel" style={{ width: 160, height: 22, borderRadius: 6 }} />
        <span className="nx-skel" style={{ width: 220, height: 14, borderRadius: 6 }} />
        <span className="nx-skel" style={{ width: '100%', height: 48, borderRadius: 12 }} />
      </Frame>
    );
  }
  if (status.error) {
    return (
      <Frame>
        <p className="dk-tc-detail" role="alert">Couldn't load your time clock. Punch from the Time Clock for now.</p>
      </Frame>
    );
  }

  const kinds = punchButtons(vm);
  const dur = punchDuration(vm, now);
  const detail = punchDetail(vm);
  const run = (kind) => () => { if (!busy) act(kind); };

  return (
    <Frame>
      <div className="dk-tc-state">
        <span className={`dk-dot dk-dot--${DOT[vm.state] || 'off'}`} aria-hidden="true" />
        <span className={`dk-tc-word is-${vm.state}`}>{vm.stateLabel}</span>
        {dur && <span className="dk-tc-dur">{dur}</span>}
      </div>
      {detail && <div className="dk-tc-detail">{detail}</div>}
      {/* A punch saved on the phone, or the copy the app opened from with no
          signal (01/01/2027) - not while the last tap already says so. */}
      {saved && !(note && !note.ok) && <p className="dk-tc-note" role="status">{saved}</p>}
      {(vm.state === 'in' || vm.state === 'break') && <ShiftTrack track={vm.track} className="dk-tc-track" />}
      {kinds.length > 0 && (
        <div className="dk-tc-actions">
          {kinds.map((k) => {
            const Icon = ICON[k];
            const working = busy === k || busy === `share:${k}`;
            return (
              <button key={k} type="button" className={`dk-tc-btn tone-${TONE[k]}`} onClick={run(k)}
                aria-busy={working || undefined} disabled={!!busy && !working}>
                <Icon aria-hidden="true" />
                <span>{busyLabel(k) || WORD[k]}</span>
              </button>
            );
          })}
        </div>
      )}
      {/* What the last tap did. */}
      {note && <p className={`dk-tc-note${note.ok ? '' : ' is-bad'}`} role={note.ok ? 'status' : 'alert'}>{note.text}</p>}
      {modals}
    </Frame>
  );
}
