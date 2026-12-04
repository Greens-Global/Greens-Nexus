// The Dashboard header's punch (Neil, 12/04/2026: "Most people interact with
// clocking in and clocking out directly from their Home Screen ... let's save
// that screen change"). On a phone the "Clocked Out >" chip that sent people
// to the Time Clock is now the punch itself: Clock In, or Clock Out with
// today's hours, and the break beside it - one tap, no trip to another
// screen. The Time Clock stays where it is (the left menu's clock, the
// module) for everything else.
//
// It runs the SAME flow as the Punch tile and My Time (usePunchClock): the
// screen share, the monitoring notice, the beginning / end of day messages,
// the break reason, the location fix and the durable punch - a tap here IS a
// punch, never a lighter copy. Loaded lazily, and only on a phone or tablet
// (DeskHome), so a computer never downloads the punch stack for a control
// it does not show (the rail's clock does this there).
import { Coffee, Play, Square } from 'lucide-react';
import { usePunchClock } from './essentials/usePunchClock.jsx';
import { formatTime } from '../lib/datetime';
import ShiftTrack from '../components/ShiftTrack';
import { trackNoteText } from '../lib/shiftTrack';

import { WORD, TONE, punchPlan, punchDuration, punchStatusLine } from './headerPunchModel.js';

const ICON = { in: Play, out: Square, break_start: Coffee, break_end: Play };

export default function HeaderPunch({ look = 'button' }) {
  const { status, vm, now, busy, busyLabel, note, act, modals } = usePunchClock();

  // Not time-tracked: nothing here (the chip before it showed nothing too).
  if (vm.exempt) return null;
  // Not read yet: the button's shape, so nothing jumps when it lands.
  if (!status) return <div className={`dk-punch dk-punch--${look} is-loading`} aria-hidden="true"><span className="nx-skel dk-punch-skel" /></div>;
  // A status that did not load: say so and keep the way to the Time Clock.
  if (status.error) {
    return (
      <div className={`dk-punch dk-punch--${look}`}>
        <button type="button" className="dk-punch-main tone-quiet"
          onClick={() => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'timeclock' } }))}>
          Open Time Clock
        </button>
      </div>
    );
  }

  const { main, side } = punchPlan(vm);
  if (!main) return null;
  const dur = punchDuration(vm, now);
  const noteText = note ? (note.short || note.text) : '';
  // The shift's hairline rides only a working button: on the green Clock In
  // a finished shift's green would not show, and it is not news there.
  const lineTrack = vm.state === 'in' || vm.state === 'break' ? vm.track : null;
  const trackText = trackNoteText(lineTrack, formatTime);
  const MainIcon = ICON[main];
  const SideIcon = side ? ICON[side] : null;
  const mainWord = busyLabel(main) || WORD[main];
  const run = (kind) => () => { if (!busy) act(kind); };

  if (look === 'split') {
    // Option B: the state as plain words, then a compact button.
    return (
      <div className={`dk-punch dk-punch--split is-${vm.state}`}>
        <span className={`dk-punch-state${note ? (note.ok ? ' is-ok' : ' is-bad') : ''}`}>
          <span className={`dk-dot ${vm.state === 'break' ? 'dk-dot--break' : vm.state === 'in' ? 'dk-dot--up' : 'dk-dot--off'}`} />
          <span className="dk-punch-state-words">
            <span className="dk-punch-state-top">{vm.state === 'in' ? 'Working' : vm.state === 'break' ? 'On Break' : 'Clocked Out'}</span>
            <span className="dk-punch-state-sub">{noteText || (vm.state === 'out' ? punchStatusLine(vm, now).replace('Out Since ', 'Since ').replace('Not Clocked In', 'Not in today') : dur)}</span>
          </span>
        </span>
        <button type="button" className={`dk-punch-btn tone-${TONE[main]}`} onClick={run(main)} aria-busy={busy === main || undefined}>
          {mainWord}
        </button>
        {side && (
          <button type="button" className={`dk-punch-side tone-${TONE[side]}`} onClick={run(side)} aria-label={WORD[side]} title={WORD[side]}>
            <SideIcon />
          </button>
        )}
        {modals}
      </div>
    );
  }

  if (look === 'slide') {
    // Option C: slide the knob across to punch - a pocket tap never punches.
    return (
      <div className={`dk-punch dk-punch--slide is-${vm.state}`}>
        <button type="button" className={`dk-punch-track tone-${TONE[main]}`} onClick={run(main)} aria-label={`${WORD[main]} - slide to confirm`}>
          <span className="dk-punch-knob"><MainIcon /></span>
          <span className="dk-punch-label">{noteText || `Slide to ${mainWord}`}</span>
          <span className="dk-punch-chev" aria-hidden="true">›››</span>
        </button>
        {side && (
          <button type="button" className={`dk-punch-side tone-${TONE[side]}`} onClick={run(side)} aria-label={WORD[side]} title={WORD[side]}>
            <SideIcon />
          </button>
        )}
        {modals}
      </div>
    );
  }

  // Option A (recommended): one button - what it does, and how long you
  // have been at it - with the break beside it. One line, the chip's 36px.
  const said = `${WORD[main]} - ${punchStatusLine(vm, now)}${trackText ? ` - ${trackText}` : ''}`;
  return (
    <div className={`dk-punch dk-punch--button is-${vm.state}`} role="group" aria-label="Time clock">
      <button type="button" className={`dk-punch-main tone-${TONE[main]}${lineTrack ? ' has-track' : ''}`}
        onClick={run(main)} aria-label={said} aria-busy={busy === main || busy === `share:${main}` || undefined}>
        <MainIcon className="dk-punch-ico" aria-hidden="true" />
        <span className="dk-punch-label">{mainWord}</span>
        {noteText ? <span className={`dk-punch-note${note.ok ? '' : ' is-bad'}`}>{noteText}</span>
          : dur && <span className="dk-punch-dur">{dur}</span>}
        {lineTrack && <ShiftTrack track={lineTrack} size="sm" ends={false} note={false} marker={false} className="dk-punch-track-line" />}
      </button>
      {side && (
        <button type="button" className={`dk-punch-side tone-${TONE[side]}`} onClick={run(side)}
          aria-label={busyLabel(side) || WORD[side]} title={WORD[side]} aria-busy={busy === side || busy === `share:${side}` || undefined}>
          <SideIcon aria-hidden="true" />
        </button>
      )}
      {/* What the last tap did, read out (the line above shows it too). */}
      <span role={note && !note.ok ? 'alert' : 'status'} className="dk-sr">{note?.text || ''}</span>
      {modals}
    </div>
  );
}
