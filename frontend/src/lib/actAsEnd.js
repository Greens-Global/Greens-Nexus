// When an Act As session is over (Neil, 12/30/2026: "the time expires [and] it
// doesn't remove the top bar so it still looks like you are acting as but you
// are actually being served your own account ... Find a way to show that it is
// expiring soon without being obnoxious").
//
// Two ways to learn it, whichever comes first: the clock here, and the SERVER
// refusing a request that carries a session which is over (another tab pressed
// Exit, this computer's clock is behind). Same words as backend act_as.ENDED.
import { useEffect, useState } from 'react';

export const ACT_AS_ENDED = 'Your Act As session has ended. Reload the page to go on as yourself.';
export const ACT_AS_ENDED_EVENT = 'nexus:act-as-ended';
export const SOON_MIN = 5;          // the last minutes are counted down in the bar

export const isActAsEnded = (status, detail) => status === 403 && detail === ACT_AS_ENDED;

// The refusal can arrive (the first /roles/me) before anything listens, so the
// session it was about is remembered as well as announced.
let endedId = '';
export const endedActAsId = () => endedId;
export function markActAsEnded(id) {
  endedId = id || '';
  window.dispatchEvent(new CustomEvent(ACT_AS_ENDED_EVENT));
}

const MIN = 60_000;
/** { over, minutes } at `now`: `minutes` only in the last few, rounded up, else null. */
export function timeLeft(expiresAt, now = Date.now()) {
  const end = expiresAt ? new Date(expiresAt).getTime() : NaN;
  if (Number.isNaN(end)) return { over: false, minutes: null };
  const left = end - now;
  if (left <= 0) return { over: true, minutes: 0 };
  return { over: false, minutes: left <= SOON_MIN * MIN ? Math.ceil(left / MIN) : null };
}
/** Milliseconds until `timeLeft` answers something else. */
export function nextChange(expiresAt, now = Date.now()) {
  const left = new Date(expiresAt).getTime() - now;
  if (!(left > 0)) return 0;
  if (left > SOON_MIN * MIN) return left - SOON_MIN * MIN;
  return left % MIN || MIN;
}

/** The bar's clock. It wakes only when the words change, and looks again when
 *  the tab or the laptop comes back: a sleeping one runs no timers. */
export function useTimeLeft(expiresAt) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return undefined;
    let timer = 0;
    const look = () => {
      clearTimeout(timer);
      setNow(Date.now());
      const wait = nextChange(expiresAt);
      if (wait) timer = setTimeout(look, wait + 20);
    };
    const back = () => { if (document.visibilityState !== 'hidden') look(); };
    look();
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    window.addEventListener('pageshow', back);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
      window.removeEventListener('pageshow', back);
    };
  }, [expiresAt]);
  return timeLeft(expiresAt, now);
}

/** "Ends in 4 minutes"; the last sixty seconds are "Ends in 1 minute". */
export const leftWords = (minutes) => `Ends in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
