// Where the sun is and which moon is out, worked out here - no location asked
// for, no network. The place is the device's time zone (a city in the middle of
// it), which is right to a few minutes: enough to know that 5:15 PM is dark in
// December and broad daylight in June.
import { LOCAL_TZ } from './worldClockZones';

const RAD = Math.PI / 180, DAY = 86_400_000;

// [latitude, longitude] for the zones our people are in.
const PLACE = {
  'America/Los_Angeles': [34.0, -118.2], 'America/Phoenix': [33.4, -112.1], 'America/Denver': [39.7, -105.0],
  'America/Chicago': [32.8, -96.8], 'America/New_York': [40.7, -74.0], 'Pacific/Honolulu': [21.3, -157.9],
  'Asia/Kolkata': [23.0, 72.6], 'Asia/Calcutta': [23.0, 72.6], 'Europe/London': [51.5, -0.1], 'Asia/Dubai': [25.2, 55.3],
};

/** { rise, set } as Dates for the day `now` is in there, or null for a zone
 *  not listed. The standard sunrise equation, good to a minute or two. */
export function sunTimes(now = new Date(), zone = LOCAL_TZ) {
  const at = PLACE[zone];
  if (!at) return null;
  const n = Math.round(now.getTime() / DAY - 10957.5 + at[1] / 360);           // the noon nearest to now there, in days since 01/01/2000
  const mean = n - at[1] / 360;
  const m = (357.5291 + 0.98560028 * mean) % 360;
  const c = 1.9148 * Math.sin(m * RAD) + 0.02 * Math.sin(2 * m * RAD) + 0.0003 * Math.sin(3 * m * RAD);
  const lam = (m + c + 180 + 102.9372) % 360;
  const transit = mean + 0.0053 * Math.sin(m * RAD) - 0.0069 * Math.sin(2 * lam * RAD);
  const dec = Math.asin(Math.sin(lam * RAD) * Math.sin(23.44 * RAD));
  const cos = (Math.sin(-0.83 * RAD) - Math.sin(at[0] * RAD) * Math.sin(dec)) / (Math.cos(at[0] * RAD) * Math.cos(dec));
  if (cos < -1 || cos > 1) return null;                                        // no sunrise that day
  const half = Math.acos(cos) / RAD / 360;
  const when = (j) => new Date((j + 10957.5) * DAY);
  return { rise: when(transit - half), set: when(transit + half) };
}

/** The moon's age as 0..1: 0 new, .25 first quarter, .5 full, .75 last quarter. */
export function moonPhase(now = new Date()) {
  const age = (now.getTime() - Date.UTC(2000, 0, 6, 18, 14)) / DAY / 29.530588853;
  return age - Math.floor(age);
}
export const isFullMoon = (now = new Date()) => Math.abs(moonPhase(now) - 0.5) < 0.02;   // the night of it, give or take

const TWILIGHT = 25 * 60_000;       // the sun sits on the horizon this long either side

/** { night: false, p } with p the sun's way across the day (0 rising, 1 set),
 *  or { night: true, phase }. */
export function skyAt(now = new Date(), zone) {
  const sun = sunTimes(now, zone);
  const day = new Date(now); day.setHours(0, 0, 0, 0);
  const rise = sun ? sun.rise.getTime() : day.getTime() + 6.5 * 3_600_000;
  const set = sun ? sun.set.getTime() : day.getTime() + 18.5 * 3_600_000;
  const t = now.getTime();
  if (t < rise - TWILIGHT || t > set + TWILIGHT) return { night: true, phase: moonPhase(now) };
  return { night: false, p: Math.min(1, Math.max(0, (t - rise) / (set - rise))) };
}
