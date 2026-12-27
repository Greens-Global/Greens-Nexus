// The weather at a jobsite (Neil, call of 10/30/2026: "when we're working on
// GS Temecula ... it should pull that weather"). Words, since 12/27/2026: the
// jobs list says today's sky in the job's own row (JobsList), and the job's
// Overview carries this row with the full forecast one press away. The rain
// and the flag are the server's (GET /construction/weather); the week is the
// widget's own forecast (GET /weather), cached ten minutes a site.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { sky, hourLabel, rainStart } from '../dashboard/weatherLib';
import { ForecastPopup } from '../dashboard/weatherWidget.jsx';

const REFRESH_MS = 15 * 60 * 1000;
const deg = (v) => (v == null ? '-' : `${Math.round(v)}°`);

// "Rain from 7 AM · 75%" / "Rain now · 75%" / "No rain expected"
function rainWords(w) {
  if (!w?.rainFrom) return 'No rain expected';
  const now = (w.current?.time || '').slice(0, 13);
  const at = w.rainFrom.slice(0, 13) <= now ? 'Rain now' : `Rain from ${hourLabel(w.rainFrom)}`;
  return w.rainChance != null ? `${at} · ${w.rainChance}%` : at;
}

/** Today at the site as one quiet row on the job's Overview; the week is one press away. */
export function SiteWeatherRow({ project }) {
  const has = !!(project.latitude && project.longitude);
  const [data, setData] = useState(null);
  const [site, setSite] = useState(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(() => {
    if (!has) return;
    api.weather(project.latitude, project.longitude, 'imperial').then(setData).catch(() => {});
    // Today's rain and the flag: the server's row for this site (the company's Weather Watch rules).
    Promise.resolve().then(() => api.getConstructionWeather?.())
      .then((d) => setSite(((d && d.sites) || []).find((s) => s.projectId === project.id)?.weather || null))
      .catch(() => setSite(null));
  }, [has, project.id, project.latitude, project.longitude]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => pollWhileVisible(load, REFRESH_MS), [load]);
  if (!has || !data?.current) return null;
  const c = data.current;
  const rain = !site ? rainStart(data.hourly || []) : null;
  const today = site ? (site.rainFrom ? rainWords(site) : 'No rain expected today')
    : rain ? (rain === data.hourly[0] ? 'Rain now' : `Rain from ${hourLabel(rain.time)}`) : 'No rain expected today';
  return (
    <>
      <button type="button" className="cj-row" onClick={() => setOpen(true)} data-site-weather="">
        <span className="cj-row-main">{deg(c.temp)} {sky(c.code, c.isDay).text}, high {deg(data.today?.high)}. <span data-today-rain="">{today}</span>{site?.flag ? <span className="cj-bad"> - {site.flagDetail || 'the work is at risk'}</span> : null}</span>
        <span className="cj-row-end">See the Week</span>
      </button>
      {open && <ForecastPopup title={project.name} data={data} onClose={() => setOpen(false)} />}
    </>
  );
}
