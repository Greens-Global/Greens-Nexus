// Workday > My Activity (Neil, 12/07/2026 - the Time Doctor gap review): a
// person's OWN monitoring data, read-only - what the desktop agent recorded
// while they were clocked in (apps, websites by name, how active, idle and
// unusual stretches) and their own screenshots for a day. GET
// /timeclock/my-activity reads only the caller's rows, so it takes no grant.
// Nothing here is deleted or changed: screenshots are evidence, and idle time
// never changes hours. No agent data in the last two weeks = no tile.
//
// The 11/17 look: sentences and hairline rows, no tiles, pills or boxes.
import { useState, useEffect, useMemo } from 'react';
import { Activity, ArrowRight } from 'lucide-react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { LoadingState } from './AsyncState';
import { NX, FONT } from '../tasks/theme';

const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function durWords(sec) {
  const m = Math.round((sec || 0) / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60), r = m % 60;
  return `${h} hour${h === 1 ? '' : 's'}${r ? ` ${r} minute${r === 1 ? '' : 's'}` : ''}`;
}

const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
const KIND_WORDS = { idle: 'No activity', unusual: 'Unusual activity', offline: 'Agent offline' };
const RATING_WORDS = { productive: 'Productive', unproductive: 'Unproductive', neutral: '' };

function Rows({ title, items }) {
  if (!items.length) return null;
  return (
    <section style={{ marginTop: 22 }}>
      <h3 style={{ margin: '0 0 6px', fontSize: 15, fontWeight: 700, color: NX.ink }}>{title}</h3>
      {items.map((it) => (
        <div key={it.key} style={{ display: 'flex', alignItems: 'baseline', gap: 12, padding: '8px 0', borderTop: `1px solid ${NX.border}`, fontSize: 13 }}>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: NX.ink }}>{it.label}</span>
          {it.note && <span style={{ color: it.noteColor || NX.dim, flexShrink: 0 }}>{it.note}</span>}
          <span style={{ color: NX.dim, flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{it.right}</span>
        </div>
      ))}
    </section>
  );
}

export function MyActivitySheet({ onClose, initial = null }) {
  const today = useMemo(() => new Date(), []);
  const start = isoDay(new Date(today.getTime() - 6 * 86400000));
  const end = isoDay(today);
  const [shotsDate, setShotsDate] = useState(end);
  const [data, setData] = useState(initial);
  const [err, setErr] = useState('');

  useEffect(() => {
    let live = true;
    setErr('');
    api.timeMyActivity(start, end, shotsDate)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setErr(e?.message || 'Could not load your activity.'); });
    return () => { live = false; };
  }, [start, end, shotsDate]);

  const sentence = data && data.totalSec
    ? `In the last 7 days the desktop agent saw ${durWords(data.totalSec)} at the computer while you were clocked in, ${data.activePct}% of it active.`
    : 'The desktop agent has not recorded anything for you in the last 7 days.';

  return (
    <Modal title="My Activity" onClose={onClose} zIndex={4050}>
      <div className="nx-fill" style={{ fontFamily: FONT, color: NX.ink }}>
        {err && <p style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{err}</p>}
        {!data && !err && <LoadingState label="Loading your activity" />}
        {data && (
          <>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>{sentence}</p>
            <p style={{ margin: '6px 0 0', fontSize: 12, color: NX.dim, lineHeight: 1.5 }}>
              Recorded only while you are clocked in on a company computer. Idle time never changes your hours.
              Websites are kept by name only - never the page, a search or what is on it.
            </p>
            <Rows title="Apps" items={(data.topApps || []).map((a) => ({ key: a.name, label: a.name, note: RATING_WORDS[a.rating] || '', right: durWords(a.seconds) }))} />
            <Rows title="Websites" items={(data.topSites || []).map((a) => ({ key: a.name, label: a.name, note: RATING_WORDS[a.rating] || '', right: durWords(a.seconds) }))} />
            <Rows title="Stretches" items={(data.stretches || []).map((s) => ({
              key: `${s.kind}-${s.startedAt}`,
              label: `${KIND_WORDS[s.kind] || s.kind}, ${s.localDate} ${clock(s.startedAt)} to ${clock(s.endedAt)}`,
              note: s.open ? 'still going' : '', right: durWords(s.seconds),
              noteColor: NX.dim,
            }))} />
            <section style={{ marginTop: 22 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>Screenshots</h3>
                <input type="date" className="form-input" aria-label="Screenshots from" value={shotsDate} max={end}
                  onChange={(e) => { if (e.target.value) { setData(null); setShotsDate(e.target.value); } }}
                  style={{ fontSize: 13, width: 160 }} />
                <span style={{ fontSize: 12, color: NX.dim }}>{(data.shots || []).length} on this day</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 10, marginTop: 10 }}>
                {(data.shots || []).map((s) => (
                  <a key={s.id} href={s.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'none', color: NX.dim, fontSize: 12 }}>
                    <img src={s.url} alt={`Screenshot at ${clock(s.at)}`} loading="lazy"
                      style={{ width: '100%', aspectRatio: '16 / 10', objectFit: 'cover', borderRadius: 6, display: 'block', background: NX.surface2 || NX.surface }} />
                    <span style={{ display: 'block', marginTop: 4 }}>{clock(s.at)}{s.idleSec >= 300 ? ` - idle ${durWords(s.idleSec)}` : ''}</span>
                  </a>
                ))}
              </div>
            </section>
          </>
        )}
      </div>
    </Modal>
  );
}

// The Workday tile: only for someone the agent has recorded in the last two weeks.
export default function MyActivityTile() {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    const now = new Date();
    api.timeMyActivity(isoDay(new Date(now.getTime() - 13 * 86400000)), isoDay(now))
      .then((d) => { if (live) setData(d); })
      .catch(() => { if (live) setData(false); });
    return () => { live = false; };
  }, []);
  if (!data || data.exempt || !(data.totalSec > 0 || (data.shots || []).length)) return null;
  return (
    <>
      <button type="button" className="dk-stat wd-stat wd-askhr" onClick={() => setOpen(true)} aria-label="My Activity">
        <span className="wd-askhr-badge" aria-hidden="true"><Activity size={18} /></span>
        <span className="wd-stat-text">
          <span className="wd-askhr-title">My Activity</span>
          <span className="wd-askhr-sub">{data.activePct}% active, last 2 weeks</span>
        </span>
        <span className="wd-askhr-cta" aria-hidden="true">Open <ArrowRight size={13} /></span>
        <ArrowRight className="wd-askhr-go" size={15} aria-hidden="true" />
      </button>
      {open && <MyActivitySheet onClose={() => setOpen(false)} />}
    </>
  );
}
