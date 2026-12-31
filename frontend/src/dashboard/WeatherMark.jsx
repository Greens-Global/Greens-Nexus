// The weather beside the Dashboard's greeting (Neil, 12/31/2026: "it should
// instead dynamically show the weather of the day at that moment based on that
// users location as an icon I think that's much better and functional").
//
// The icon is the sky where the person is, now; pointing at it says the
// temperature and the place, and a click opens the forecast. Where they are is
// the device's own position when they have allowed it, else their work site,
// else a city in their time zone, and the forecast says which one it used. The
// browser is never made to ask by opening Home: that is the popup's button.
// With no answer there is no icon - never a made-up sky. Computers only: a
// phone keeps the line for the words.
import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { useIsMobile } from '../lib/useIsMobile';
import { LOCAL_TZ } from '../lib/worldClockZones';
import { locate, readHere, saveHere } from './weatherPlace';
import { sky } from './weatherLib';

const ForecastPopup = lazy(() => import('./weatherWidget.jsx').then((m) => ({ default: m.ForecastPopup })));
const REFRESH_MS = 15 * 60_000;
const PHONE = '(max-width: 640px)';       // where style.css puts the headline on one line

const CLOUD = 'M9.4 25.5a5.9 5.9 0 0 1-.7-11.76A7.9 7.9 0 0 1 23.9 12.3a6.65 6.65 0 0 1-.35 13.2Z';
const RAYS = [0, 45, 90, 135, 180, 225, 270, 315];
const Sun = ({ x = 16, y = 16, r = 6.6, reach = 12.6 }) => (
  <g transform={`translate(${x} ${y})`}>
    {RAYS.map((a) => <path key={a} className="wm-ray" d={`M${r + 2.9} 0H${reach}`} transform={`rotate(${a})`} />)}
    <circle r={r} className="wm-sun" />
  </g>
);
const Moon = ({ at = '' }) => <path className="wm-moon" transform={at} d="M20.6 4.6A11.6 11.6 0 1 0 27.6 20.7 9.6 9.6 0 0 1 20.6 4.6Z" />;
const Cloud = ({ at = '', back = false }) => <path className={back ? 'wm-cloud-back' : 'wm-cloud'} transform={at} d={CLOUD} />;
const Drops = ({ long = false }) => [10.5, 16.2, 21.9].map((x, i) => <path key={x} className="wm-rain" d={`M${x} ${23.8 + (i % 2) * 1.2}l-${long ? 2 : 1.1} ${long ? 5.6 : 3}`} />);
const UP = 'translate(0 -4.5)';           // a cloud that lets something fall

const PICTURES = {
  sun: () => <Sun />,
  moon: () => <Moon />,
  sunCloud: () => <><Sun x={21} y={11} r={5} reach={9.6} /><Cloud at="translate(-1.6 3) scale(.92)" /></>,
  moonCloud: () => <><Moon at="translate(11.4 .6) scale(.66)" /><Cloud at="translate(-1.6 3) scale(.92)" /></>,
  cloud: () => <><Cloud back at="translate(9.4 -1.6) scale(.72)" /><Cloud at="translate(-1 2) scale(.96)" /></>,
  fog: () => <><Cloud at={UP} />{[24.4, 28.6].map((y, i) => <path key={y} className="wm-fog" d={i ? 'M9.5 28.6H25' : 'M6 24.4H21.5'} />)}</>,
  drizzle: () => <><Cloud at={UP} /><Drops /></>,
  rain: () => <><Cloud at={UP} /><Drops long /></>,
  snow: () => <><Cloud at={UP} />{[[10.4, 25], [16.2, 28.2], [22, 25]].map(([x, y]) => <path key={x} className="wm-snow" transform={`translate(${x} ${y})`} d="M0-2.4V2.4M-2.1-1.2L2.1 1.2M-2.1 1.2L2.1-1.2" />)}</>,
  storm: () => <><Cloud at={UP} /><path className="wm-bolt" d="M17.8 17.4L12.2 24.6H15.8L14.2 30.6L20.6 22.8H16.8L19.4 17.4Z" /></>,
};
/** Which picture a WMO weather code is, by day or by night. */
export function pictureOf(code, isDay = true) {
  const c = Number(code);
  if (code == null || !Number.isFinite(c)) return '';
  if (c <= 0) return isDay ? 'sun' : 'moon';
  if (c <= 2) return isDay ? 'sunCloud' : 'moonCloud';
  if (c === 3) return 'cloud';
  if (c === 45 || c === 48) return 'fog';
  if (c >= 51 && c <= 57) return 'drizzle';
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) return 'snow';
  if (c >= 95) return 'storm';
  return c >= 61 && c <= 82 ? 'rain' : 'cloud';
}
export function WeatherIcon({ code, isDay }) {
  const Picture = PICTURES[pictureOf(code, isDay)];
  return Picture ? <svg className="wm" data-sky={pictureOf(code, isDay)} viewBox="0 0 32 32" aria-hidden="true" focusable="false"><Picture /></svg> : null;
}

const WHERE = {
  device: () => 'Where you are now.',
  site: (place) => `This is the weather at your work site, ${place}.`,
  zone: (place) => `This is the weather in ${place}, for your time zone.`,
};
async function allowed() {
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted'; } catch { return false; }
}

export default function WeatherMark({ actingAs = false }) {
  const phone = useIsMobile(PHONE);
  const [got, setGot] = useState(undefined);      // undefined = on its way, null = no answer
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState('');
  const load = useCallback(async (ask = false) => {
    let at = null;
    // Acting as someone, this device is not where they are.
    if (!actingAs && (ask || await allowed())) {
      const p = await locate();
      if (p.error) { at = ask ? null : readHere(); if (ask) { setSaid(p.error === 'denied' ? 'Your browser is set not to share your location with Nexus. Allow it in the browser\u2019s site settings, then try again.' : 'Your location could not be read. Try again in a minute.'); return; } }
      else { at = { lat: p.lat, lon: p.lon }; saveHere(at); setSaid(''); }
    }
    try { const r = await api.weatherHere({ ...(at || {}), zone: LOCAL_TZ }); setGot(r?.forecast?.current?.code == null ? null : r); }
    catch { setGot((was) => was || null); }        // what it showed a moment ago is still the weather
  }, [actingAs]);
  useEffect(() => {
    if (phone) return undefined;
    load();
    return pollWhileVisible(() => load(), REFRESH_MS);
  }, [phone, load]);
  if (phone || got === null) return null;
  if (!got) return <span className="dk-weather" aria-hidden="true" />;
  const now = got.forecast.current;
  const words = `${Math.round(now.temp)}°, ${sky(now.code, now.isDay).text}${got.place ? ` in ${got.place}` : ''}`;
  return (
    <>
      <button type="button" className="dk-weather" onClick={() => setOpen(true)} title={`${words}. Open the forecast`} aria-label={`${words}. Open the forecast`}><WeatherIcon code={now.code} isDay={now.isDay} /></button>
      {open && (
        <Suspense fallback={null}>
          <ForecastPopup title={got.place || 'Your Location'} data={got.forecast} onClose={() => { setOpen(false); setSaid(''); }}
            note={<p className="dk-weather-note">{said || WHERE[got.from]?.(got.place)}{!actingAs && got.from !== 'device' && <> <button type="button" className="dk-head-link" onClick={() => load(true)}>Use My Location</button></>}</p>} />
        </Suspense>
      )}
    </>
  );
}
