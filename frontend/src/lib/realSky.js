// Which moon is out, worked out here with no network.
const DAY = 86_400_000;

/** The moon's age as 0..1: 0 new, .25 first quarter, .5 full, .75 last quarter. */
export function moonPhase(now = new Date()) {
  const age = (now.getTime() - Date.UTC(2000, 0, 6, 18, 14)) / DAY / 29.530588853;
  return age - Math.floor(age);
}
export const isFullMoon = (now = new Date()) => Math.abs(moonPhase(now) - 0.5) < 0.02;   // the night of it, give or take
