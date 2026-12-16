// Is Rephrase with AI usable on this server? (Neil, 12/16/2026.) Nexus AI is
// off unless Neil or Visesh turns it on, and while it is off the description
// editor's Rephrase button could only ever answer "isn't configured" - so the
// button is drawn only when the server says the feature works. One question a
// browser session, shared by every editor on screen. A read that fails is
// "no" for now and is asked again by the next editor that opens.
import { useEffect, useState } from 'react';
import { api } from '../api';

let asked = null;

export function taskAiOn() {
  if (!asked) {
    asked = api.taskAiStatus()
      .then((r) => !!r?.rephrase)
      .catch(() => { asked = null; return false; });
  }
  return asked;
}

export function useTaskAi() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    taskAiOn().then((v) => { if (live) setOn(v); });
    return () => { live = false; };
  }, []);
  return on;
}

/** Tests only: forget the answer. */
export function forgetTaskAi() { asked = null; }
