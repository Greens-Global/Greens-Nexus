import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MOTION, EASE_OUT, motionWait } from '../lib/motion';

// The Roll (Neil, 12/08/2026, options https://claude.ai/artifact/TTiB8zyQjegYbUyrzeJnon):
// a button that carries its own answer. Its label rolls up into a ring and
// the working word, the ring becomes a check in the same spot while the word
// rolls on ("Creating…" to "Created"), and the label comes back.
//
//   - Success always rolls FORWARD (up). Only a refusal rolls BACK (down), and
//     a save that threw also nudges the button sideways - the caller still
//     says why, in its own words.
//   - Snappy by rule, not by luck: an answer inside GATE_MS never shows the
//     ring (the label rolls straight to the check); once the ring shows it
//     stays MIN_MS so it never flickers; the check holds DONE_MS.
//   - The button never changes width: every face sits in one grid cell and
//     the longest label sizes it. Inside it each face is centered on its own
//     words, so when "Creating…" becomes the shorter "Created" the mark
//     glides the few pixels to its new center instead of jumping.
//   - With motion off (reduced motion, tests) nothing waits and nothing
//     moves: the faces swap as the work does.
//
// Two ways to drive it:
//   onClick returns a promise   the button runs itself. Resolve `false` =
//                               "nothing happened" (a missing field): it
//                               rolls back quietly. Reject = it failed: it
//                               rolls back and nudges. Resolve a FUNCTION =
//                               what to do once the check has been seen
//                               (close the form) - the button holds every
//                               other press until then, and runs it at once
//                               if the form goes away first, so it is never
//                               lost.
//   busy / done props           the caller's own flags (SaveRow, New Task).
//                               `usePressed` works them out for a reply box,
//                               where one parent `busy` serves several
//                               buttons and the box empties when its words
//                               went.
//
// `onDone` is called once the check has been SEEN (SEEN_MS after it lands) -
// the moment for a form to close.
export const GATE_MS = 120;
export const MIN_MS = 320;
export const DONE_MS = 1600;
export const SEEN_MS = 450;
const SETTLE_MS = 280;   // a little longer than the roll: then the face that left is taken out

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function Mark({ mark, was }) {
  return (
    <span className="nx-lbtn-mark" data-mark={mark} aria-hidden="true">
      {(mark === 'busy' || was === 'busy') && (
        <svg key="ring" className="nx-lbtn-ring" viewBox="0 0 16 16">
          <circle className="nx-lbtn-trk" cx="8" cy="8" r="6" />
          <circle className="nx-lbtn-arc" cx="8" cy="8" r="6" />
        </svg>
      )}
      {mark === 'done' && (
        <svg key="check" className="nx-lbtn-ck" viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 4.8" /></svg>
      )}
    </span>
  );
}

export default function LoadingButton({
  children, icon = null, busy: busyProp, done = false, onClick, onDone,
  busyLabel = 'Saving…', doneLabel = 'Saved', className = 'primary-btn', disabled = false, style, ...rest
}) {
  const [ownBusy, setOwnBusy] = useState(false);
  const [closing, setClosing] = useState(false);   // the check is up and the caller's next step is waiting on it
  const after = useRef(null);
  // What is on the button now, what it rolled away from, and which way.
  const [shown, setShown] = useState({ state: busyProp ? 'busy' : 'idle', from: '', back: false, nudge: false });
  const cur = useRef(shown.state);
  const ringAt = useRef(0);
  const timers = useRef({});
  const alive = useRef(true);
  const was = useRef({ busy: busyProp, done });
  const doneFn = useRef(onDone);
  useEffect(() => { doneFn.current = onDone; });
  useEffect(() => {
    alive.current = true;
    if (cur.current === 'busy' && !ringAt.current) ringAt.current = now();   // born working: its ring starts now
    const held = timers.current;
    return () => {
      alive.current = false;
      Object.values(held).forEach(clearTimeout);
      const f = after.current; after.current = null;
      if (f) f();   // the form went away before the check was seen: its next step still happens
    };
  }, []);
  const seen = () => {
    const f = after.current; after.current = null;
    if (f) { setClosing(false); f(); }
    doneFn.current?.();
  };

  // Run now when there is nothing to wait for, else on a timer of its own kind.
  const later = (kind, ms, fn) => {
    clearTimeout(timers.current[kind]);
    if (!ms) { fn(); return; }
    timers.current[kind] = setTimeout(() => { if (alive.current) fn(); }, ms);
  };

  const show = (next, { back = false, nudge = false } = {}) => {
    const from = cur.current;
    cur.current = next;
    if (next === 'busy') ringAt.current = now();
    if (from === next) { setShown((s) => (s.nudge === nudge ? s : { ...s, nudge })); return; }
    const moving = !!motionWait(SETTLE_MS);
    setShown({ state: next, from: moving ? from : '', back, nudge });
    if (moving) later('settle', SETTLE_MS, () => setShown((s) => (s.from ? { ...s, from: '' } : s)));
    clearTimeout(timers.current.hold);
    if (next === 'done') {
      later('hold', DONE_MS, () => show('idle'));
      later('seen', motionWait(SEEN_MS), seen);
    }
  };

  // The work began: the ring waits behind the gate.
  const start = () => {
    clearTimeout(timers.current.hold);
    setShown((s) => (s.nudge ? { ...s, nudge: false } : s));
    if (cur.current === 'busy') { clearTimeout(timers.current.step); return; }
    later('step', motionWait(GATE_MS), () => show('busy'));
  };
  // The work answered: a ring that is showing finishes its minimum first.
  const leave = (next, how) => {
    const wait = cur.current === 'busy' ? motionWait(Math.max(0, Math.ceil(MIN_MS - (now() - ringAt.current)))) : 0;
    later('step', wait, () => show(next, how));
  };

  // The caller's own flags.
  useEffect(() => {
    const prev = was.current;
    was.current = { busy: busyProp, done };
    if (busyProp && !prev.busy) start();
    else if (busyProp !== undefined && !busyProp && prev.busy) leave(done ? 'done' : 'idle', { back: !done });
    else if (done && !prev.done && !busyProp) leave('done');
    else if (!done && prev.done && cur.current === 'done') show('idle');
  // start / leave / show read refs and timers only
  }, [busyProp, done]);   // eslint-disable-line react-hooks/exhaustive-deps

  // The working face re-centers when its word changes length: glide it there.
  const faceEl = useRef(null);
  const faceX = useRef(null);
  useLayoutEffect(() => {
    const el = shown.state === 'idle' ? null : faceEl.current;
    const x = el ? el.offsetLeft : null;
    const dx = x != null && faceX.current != null ? faceX.current - x : 0;
    faceX.current = x;
    if (dx && motionWait(MOTION.md) && typeof el.animate === 'function') {
      el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: MOTION.md, easing: EASE_OUT });
    }
  }, [shown.state]);

  const busy = busyProp ?? ownBusy;
  const click = (e) => {
    if (after.current) return;
    const out = onClick?.(e);
    if (busyProp !== undefined || !out || typeof out.then !== 'function') return;
    setOwnBusy(true);
    start();
    out.then(
      (v) => {
        if (!alive.current) { if (typeof v === 'function') v(); return; }
        setOwnBusy(false);
        if (typeof v === 'function') { after.current = v; setClosing(true); }
        leave(v === false ? 'idle' : 'done', { back: v === false });
      },
      () => { if (alive.current) { setOwnBusy(false); leave('idle', { back: true, nudge: true }); } },
    );
  };

  const { state, from } = shown;
  const work = state !== 'idle';
  const mark = work ? state : from;                                // what the working face shows
  const lastWord = work && from && from !== 'idle' ? from : '';    // the word rolling away inside it
  const word = (s) => (s === 'done' ? doneLabel : busyLabel);
  // The two faces keep their order and their nodes (a node that is moved in
  // the document starts its animations over), and the label is always there,
  // seen or not, so the button is never narrower than its own words.
  return (
    <>
      <button type="button" {...rest} className={`${className} nx-lbtn`} data-state={state} data-from={from || undefined}
        data-back={shown.back ? '' : undefined} data-nudge={shown.nudge ? '' : undefined} aria-busy={busy || undefined}
        disabled={disabled || busy || closing || state === 'busy'} onClick={click} style={style}
        data-w-busy={busyLabel} data-w-done={doneLabel}>
        <span className={`nx-lbtn-face ${!work ? 'is-in' : from === 'idle' ? 'is-out' : 'is-off'}`} aria-hidden={work || undefined}>{icon}{children}</span>
        {mark && (
          <span ref={faceEl} className={`nx-lbtn-face ${work ? 'is-in' : 'is-out'}`} aria-hidden={!work || undefined}>
            <Mark mark={mark} was={work ? from : ''} />
            <span className="nx-lbtn-words">
              {lastWord && <span key={lastWord} className="nx-lbtn-word is-out" aria-hidden="true">{word(lastWord)}</span>}
              <span key={mark} className={`nx-lbtn-word${work ? ' is-in' : ''}`}>{word(mark)}</span>
            </span>
          </span>
        )}
      </button>
      <span className="nx-sr" role="status">{state === 'busy' ? busyLabel : state === 'done' ? doneLabel : ''}</span>
    </>
  );
}

// For a box that STAYS on screen and whose save is its parent's (a reply box:
// one `busy` flag over Send, Send and Wait, Add Note). `press(name)` just
// before asking; `of(name)` is then that button's own `busy` / `done`, so the
// ring and the check go to the button that was pressed and to no other - a
// save started somewhere else lights nothing here. `ok` says the words went
// (the box is empty): `done` holds from the moment `busy` ends with `ok`
// until the next press or the next word typed.
export function usePressed(busy, ok) {
  const [s, setS] = useState({ busy, name: '', phase: '' });
  let v = s;
  if (v.busy !== busy) {
    v = { ...v, busy, phase: busy ? (v.phase === 'asked' ? 'busy' : '') : (v.phase === 'busy' && ok ? 'done' : '') };
  }
  if (v.phase === 'done' && !ok) v = { ...v, phase: '' };
  if (v !== s) setS(v);
  const press = (name) => setS((x) => (x.busy ? x : { ...x, name, phase: 'asked' }));
  const of = (name) => ({ busy: busy && v.name === name && v.phase === 'busy', done: v.name === name && v.phase === 'done' });
  return { press, of, name: v.name };
}
