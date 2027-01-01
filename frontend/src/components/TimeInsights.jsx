import { useState, useEffect, useMemo } from 'react';
import { Monitor, Globe, Activity, Clock, Zap, TrendingUp, ChevronDown, Coffee, Users, Trophy, SlidersHorizontal, X } from 'lucide-react';
import { api } from '../api';
import { formatTime } from '../lib/datetime';
import { Spinner, LoadingState, ErrorBanner } from './AsyncState';
import { useRole } from '../contexts/RoleContext';

// ── Time Insights - workforce activity analytics ──────────────────────────────
// Powered by the desktop agent's foreground-app + URL + activity samples
// (api.timeInsights). Designed to read at a glance: a productivity ring, an
// hourly activity strip, top apps/sites rated productive/neutral/unproductive, a
// team leaderboard, and a live activity log. All on the Nexus theme, animated
// with CSS keyframes (transform/animation only + forwards fill, so nothing is
// ever left invisible if a tab backgrounds).

if (typeof document !== 'undefined' && !document.getElementById('ti-anim')) {
  const s = document.createElement('style');
  s.id = 'ti-anim';
  s.textContent = `
    @keyframes tiFade { from { opacity: .15; transform: translateY(9px); } to { opacity: 1; transform: none; } }
    @keyframes tiGrow { from { transform: scaleX(.02); } to { transform: scaleX(1); } }
    @keyframes tiRise { from { transform: scaleY(.04); } to { transform: scaleY(1); } }
    @keyframes tiRing { from { stroke-dashoffset: var(--ring-c); } }
    @keyframes tiShim { from { background-position: -400px 0; } to { background-position: 400px 0; } }
    .ti-fade { animation: tiFade .5s cubic-bezier(.22,1,.36,1) forwards; }
    .ti-grow { transform-origin: left;   animation: tiGrow .7s cubic-bezier(.22,1,.36,1) forwards; }
    .ti-rise { transform-origin: bottom; animation: tiRise .6s cubic-bezier(.22,1,.36,1) forwards; }
    .ti-ring { animation: tiRing 1.1s cubic-bezier(.22,1,.36,1) forwards; }
    .ti-row  { transition: background .12s ease; border-radius: 8px; }
    .ti-row:hover { background: var(--mist); }`;
  document.head.appendChild(s);
}

const RATE = {
  productive:   { c: 'hsl(var(--color-green))', label: 'Productive' },
  neutral:      { c: 'hsl(var(--color-blue))',  label: 'Neutral' },
  unproductive: { c: '#dc2626',                 label: 'Unproductive' },
};
const rateOf = (r) => RATE[r] || RATE.neutral;

const fmtDur = (sec) => {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
};
const initials = (s) => (s || '?').replace(/^www\./, '').slice(0, 2).toUpperCase();
const hueOf = (s) => { let h = 0; for (const ch of (s || '')) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
const localTime = (iso) => { try { return new Date(iso + (iso.endsWith('Z') ? '' : 'Z')).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); } catch { return iso; } };

const CARD = { background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, padding: '18px 20px', boxShadow: 'var(--wk-shadow)' };
// Card-header title (Work OS grammar - sentence case, no uppercase tracking).
const H = { fontSize: 13, fontWeight: 600, color: 'var(--ink)', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 7 };

// ── Productivity ring ─────────────────────────────────────────────────────────
function Ring({ pct, size = 118, stroke = 12, color }) {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const off = c * (1 - Math.max(0, Math.min(100, pct)) / 100);
  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--mist)" strokeWidth={stroke} />
        <circle className="ti-ring" cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke}
          strokeLinecap="round" strokeDasharray={c} strokeDashoffset={off} style={{ '--ring-c': c }} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
        <span style={{ fontSize: 24, fontWeight: 700, color: 'var(--ink)', lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{pct}%</span>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', marginTop: 3 }}>Productive</span>
      </div>
    </div>
  );
}

function StatBlock({ icon: Icon, label, value, accent, bar }) {
  return (
    <div style={{ flex: '1 1 130px', minWidth: 120 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
        <Icon size={13} style={{ color: accent }} />
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>{label}</span>
      </div>
      <div style={{ fontSize: 24, fontWeight: 700, color: 'var(--ink)', fontVariantNumeric: 'tabular-nums', lineHeight: 1 }}>{value}</div>
      {bar != null && (
        <div style={{ height: 5, borderRadius: 3, background: 'var(--mist)', overflow: 'hidden', marginTop: 8 }}>
          <div className="ti-grow" style={{ width: `${bar}%`, height: '100%', background: accent, borderRadius: 3 }} />
        </div>
      )}
    </div>
  );
}

// ── Hourly activity strip (active vs idle across the day) ─────────────────────
function HourStrip({ hourly }) {
  const withData = hourly.filter(h => h.totalSec > 0);
  if (!withData.length) return <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0' }}>No activity recorded yet.</div>;
  const lo = Math.max(0, Math.min(...withData.map(h => h.hour)) - 1);
  const hi = Math.min(23, Math.max(...withData.map(h => h.hour)) + 1);
  const span = hourly.slice(lo, hi + 1);
  const max = Math.max(1, ...span.map(h => h.totalSec));
  const label = (h) => { const ap = h < 12 ? 'a' : 'p'; const hr = h % 12 || 12; return `${hr}${ap}`; };
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 96 }}>
        {span.map(h => {
          const th = Math.max(h.totalSec ? 3 : 1, (h.totalSec / max) * 92);
          const aPct = h.totalSec ? (h.activeSec / h.totalSec) * 100 : 0;
          return (
            <div key={h.hour} title={`${label(h.hour)} - active ${fmtDur(h.activeSec)} of ${fmtDur(h.totalSec)}`}
              style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', minWidth: 0, height: '100%' }}>
              <div className="ti-rise" style={{ height: th, borderRadius: '4px 4px 2px 2px', overflow: 'hidden', display: 'flex', flexDirection: 'column-reverse', background: 'var(--mist)' }}>
                <div style={{ height: `${aPct}%`, background: 'var(--wk-brand)' }} />
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 3, marginTop: 6 }}>
        {span.map((h, i) => (
          <span key={h.hour} style={{ flex: 1, textAlign: 'center', fontSize: 11, color: 'var(--muted)', minWidth: 0 }}>
            {(span.length <= 12 || i % 2 === 0) ? label(h.hour) : ''}
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 16, marginTop: 10, fontSize: 11 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><span style={{ width: 9, height: 9, borderRadius: 3, background: 'var(--wk-brand)' }} /><span style={{ color: 'var(--muted)', fontWeight: 600 }}>Active</span></span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}><span style={{ width: 9, height: 9, borderRadius: 3, background: 'var(--mist)' }} /><span style={{ color: 'var(--muted)', fontWeight: 600 }}>Idle / tracked</span></span>
      </div>
    </div>
  );
}

// ── App / website row ─────────────────────────────────────────────────────────
function ItemRow({ name, seconds, pct, max, rating, isSite }) {
  const R = rateOf(rating);
  const w = max ? Math.max(2, (seconds / max) * 100) : 0;
  const disp = isSite ? name.replace(/^www\./, '') : name;
  return (
    <div className="ti-row" style={{ padding: '7px 8px', margin: '0 -8px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 5 }}>
        <span style={{ width: 22, height: 22, flexShrink: 0, borderRadius: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 11, fontWeight: 800, color: '#fff', background: `hsl(${hueOf(disp)} 55% 52%)` }}>{initials(disp)}</span>
        <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{disp}</span>
        {rating && (
          <span style={{ fontSize: 11, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.03em', color: R.c,
            background: `${R.c}18`, padding: '2px 6px', borderRadius: 5, flexShrink: 0 }}>{R.label[0]}</span>
        )}
        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', flexShrink: 0, fontVariantNumeric: 'tabular-nums', minWidth: 52, textAlign: 'right' }}>{fmtDur(seconds)}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 32 }}>
        <div style={{ flex: 1, height: 7, borderRadius: 5, background: 'var(--mist)', overflow: 'hidden' }}>
          <div className="ti-grow" style={{ width: `${w}%`, height: '100%', background: R.c, borderRadius: 5, opacity: 0.9 }} />
        </div>
        <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 700, width: 30, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{pct}%</span>
      </div>
    </div>
  );
}

// Stretch times carry their own offset ("+00:00"), unlike the log's bare times.
const stretchTime = (iso) => formatTime(iso);
const STRETCH_WORDS = { idle: 'No activity', unusual: 'Unusual activity', offline: 'Agent offline' };

// ── Rate apps & URLs ──────────────────────────────────────────────────────────
// Managers tag apps/domains productive / neutral / unproductive; the ratings drive
// the ring, the composition bar and the pills across the dashboard.
// The rated list (Settings > Workforce Analytics > App & Website Ratings since
// Oct 23); the modal below wraps it for the Activity tab.
// A company may keep its own ratings over the organization's (Neil,
// 12/07/2026): `companyId` set = that company's view - its own rows say so and
// "Use the Default" goes back to the organization's rating. Apps and sites
// nobody has rated yet (`unrated`, most time first) lead the list.
export function RatingsList({ seed, onChanged, companyId = '', unrated = [] }) {
  const [ratings, setRatings] = useState({});   // key -> rating
  const [own, setOwn] = useState({});           // key -> true when the company rated it itself
  const [items, setItems] = useState(seed);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [saveErr, setSaveErr] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setLoading(true); setLoadErr('');
    (companyId ? api.timeCompanyRatings(companyId) : api.timeRatings()).then(rs => {
      const m = {}, o = {}; rs.forEach(r => { m[r.key] = r.rating; if (r.own) o[r.key] = true; });
      setRatings(m); setOwn(o);
      const known = new Set(seed.map(i => i.key));
      const extra = rs.filter(r => !known.has(r.key)).map(r => ({ key: r.key, kind: r.kind, label: r.label || r.key }));
      setItems([...seed, ...extra]);
    }).catch(e => setLoadErr(e?.message || 'Could not load the ratings.')).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, attempt]);

  async function setRate(item, rating) {
    const was = ratings[item.key], wasOwn = own[item.key];
    setSaveErr('');
    setRatings(m => ({ ...m, [item.key]: rating }));
    if (companyId) setOwn(o => ({ ...o, [item.key]: true }));
    try {
      await api.timeSetRating({ key: item.key, kind: item.kind, label: item.label, rating, ...(companyId ? { company_id: companyId } : {}) });
      onChanged?.();
    } catch (e) {
      // Refused: back to what is saved, unless it was rated again meanwhile.
      setRatings(m => (m[item.key] === rating ? { ...m, [item.key]: was } : m));
      if (companyId) setOwn(o => ({ ...o, [item.key]: wasOwn }));
      setSaveErr(`${item.label}: ${e?.message || 'the rating could not be saved.'}`);
    }
  }

  async function restoreDefault(item) {
    setSaveErr('');
    setOwn(o => { const n = { ...o }; delete n[item.key]; return n; });
    try {
      await api.timeClearCompanyRating(companyId, item.key);
      const rs = await api.timeCompanyRatings(companyId);
      const m = {}; rs.forEach(r => { m[r.key] = r.rating; });
      setRatings(m);
      onChanged?.();
    } catch (e) {
      setOwn(o => ({ ...o, [item.key]: true }));
      setSaveErr(`${item.label}: ${e?.message || 'the default could not be restored.'}`);
    }
  }

  const unratedKeys = new Set((unrated || []).map(u => u.key));
  const notRated = items.filter(i => unratedKeys.has(i.key) && !ratings[i.key]);
  const apps = items.filter(i => i.kind === 'app' && !notRated.includes(i));
  const sites = items.filter(i => i.kind === 'domain' && !notRated.includes(i));
  const Group = ({ title, icon: Icon, list }) => list.length === 0 ? null : (
    <div style={{ marginBottom: 16 }}>
      <div style={{ ...H, marginBottom: 8 }}><Icon size={12} /> {title}</div>
      {list.map(it => {
        const cur = ratings[it.key] || 'neutral';
        return (
          <div key={it.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
            <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.label}</span>
            {companyId && own[it.key] && (
              <button type="button" onClick={() => restoreDefault(it)}
                style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'var(--wk-brand-ink)', fontFamily: 'inherit' }}>
                Use the Default
              </button>
            )}
            <div style={{ display: 'inline-flex', border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden' }}>
              {['productive', 'neutral', 'unproductive'].map(rk => {
                const on = cur === rk; const R = rateOf(rk);
                return (
                  <button key={rk} onClick={() => setRate(it, rk)} title={R.label}
                    style={{ border: 'none', cursor: 'pointer', padding: '5px 11px', fontSize: 11, fontWeight: 700, fontFamily: 'var(--wk-font)',
                      background: on ? R.c : 'transparent', color: on ? '#fff' : 'var(--muted)' }}>{R.label[0]}</button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );

  if (loading) return <div style={{ padding: 24, textAlign: 'center' }}><Spinner size="inline" /></div>;
  if (loadErr) return <ErrorBanner message={loadErr} onRetry={() => setAttempt(n => n + 1)} />;
  if (apps.length + sites.length === 0) return <div style={{ fontSize: 13, color: 'var(--muted)', textAlign: 'center', padding: 20 }}>No apps or websites tracked yet - they'll appear here once activity comes in.</div>;
  return <>{saveErr && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginBottom: 10 }}>{saveErr}</div>}<Group title="Not rated yet" icon={SlidersHorizontal} list={notRated} /><Group title="Applications" icon={Monitor} list={apps} /><Group title="Websites" icon={Globe} list={sites} /></>;
}

export function RatingsModal({ seed, onClose, onChanged, unrated }) {
  // A rating for every company needs access to every company; anyone else
  // rates for their own (PUT /timeclock/ratings demands the same).
  const role = useRole();
  const limited = !!role?.hrTeam || Array.isArray(role?.hrScope);
  const [companies, setCompanies] = useState(null);   // null = loading, false = failed
  const [companyId, setCompanyId] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    api.timeMonitoringCompanies?.().then(cs => {
      const list = Array.isArray(cs) ? cs : [];
      setCompanies(list);
      if (limited) setCompanyId(c => c || list[0]?.id || '');
    }).catch(() => setCompanies(false));
  }, [limited, attempt]);
  return (
    <div onClick={e => e.target === e.currentTarget && onClose()}
      style={{ position: 'fixed', inset: 0, zIndex: 1500, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 18, fontFamily: 'var(--wk-font)' }}>
      <div className="nx-popup" style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, display: 'flex', flexDirection: 'column', boxShadow: '0 24px 70px rgba(17,24,39,0.30)' }}>
        <div style={{ padding: '16px 22px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="wkc-chip"><SlidersHorizontal size={14} /></span>
          <div style={{ flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>Rate apps &amp; websites</h3>
            <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>Sets the productive / neutral / unproductive split across the dashboard. Also under Settings &gt; Workforce Analytics.</p>
          </div>
          <button aria-label="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '16px 22px', overflowY: 'auto' }}>
          {companies?.length > 0 && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, fontSize: 13 }}>
              <span style={{ fontWeight: 600 }}>Applies to</span>
              <select className="form-input" data-nx-noguard="" value={companyId} onChange={e => setCompanyId(e.target.value)} style={{ fontSize: 13, minWidth: 200 }}>
                {!limited && <option value="">Every company</option>}
                {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
          )}
          {limited && !companyId
            ? (companies === false ? <ErrorBanner message="The companies could not be loaded." onRetry={() => { setCompanies(null); setAttempt(n => n + 1); }} />
              : companies ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>Your People record has no company, so there are no ratings for you to set.</div>
              : <Spinner size="inline" />)
            : <RatingsList key={companyId} seed={seed} onChanged={onChanged} companyId={companyId} unrated={unrated} />}
        </div>
      </div>
    </div>
  );
}

export default function TimeInsights({ start, end, people = [] }) {
  const [email, setEmail] = useState('');
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [rateOpen, setRateOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // Rating apps changes the split for the whole company: the full Employee
  // Tracking grant or administrator, as PUT /timeclock/ratings demands.
  const canRate = !!useRole()?.canAccessModule?.('employee-tracking', 'administrator', 'full');

  useEffect(() => {
    setData(null); setErr('');
    let live = true;
    api.timeInsights(email, start, end)
      .then(d => { if (live) setData(d); })
      .catch(e => { if (live) setErr(e?.message || 'Could not load insights'); });
    return () => { live = false; };
  }, [email, start, end, reloadKey]);

  const rateSeed = useMemo(() => {
    const seen = new Map();
    // Unrated first, most time first (12/07/2026), so the ratings that matter get set first.
    (data?.unrated || []).forEach(u => seen.set(u.key, { key: u.key, kind: u.kind, label: u.label }));
    (data?.topApps || []).forEach(a => seen.set(a.name.toLowerCase(), { key: a.name.toLowerCase(), kind: 'app', label: a.name }));
    (data?.topSites || []).forEach(s => seen.set(s.name, { key: s.name, kind: 'domain', label: s.name }));
    return [...seen.values()];
  }, [data]);

  const maxApp = useMemo(() => Math.max(1, ...(data?.topApps || []).map(a => a.seconds)), [data]);
  const maxSite = useMemo(() => Math.max(1, ...(data?.topSites || []).map(a => a.seconds)), [data]);
  const maxMember = useMemo(() => Math.max(1, ...(data?.byMember || []).map(m => m.totalSec)), [data]);
  const cats = data?.byCategory || { productive: 0, neutral: 0, unproductive: 0 };
  const catTotal = Math.max(1, cats.productive + cats.neutral + cats.unproductive);
  const isTeam = !email;

  const selector = (
    <>
    {rateOpen && <RatingsModal seed={rateSeed} unrated={data?.unrated || []} onClose={() => setRateOpen(false)} onChanged={() => setReloadKey(k => k + 1)} />}
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, flexWrap: 'wrap' }}>
      <div style={{ position: 'relative' }}>
        <select value={email} onChange={e => setEmail(e.target.value)} className="form-input"
          style={{ appearance: 'none', paddingRight: 32, fontSize: 13, fontWeight: 700, minWidth: 200 }}>
          <option value="">👥 Whole team</option>
          {people.map(p => <option key={p.email} value={p.email}>{p.name || p.email}</option>)}
        </select>
        <ChevronDown size={14} style={{ position: 'absolute', right: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)', pointerEvents: 'none' }} />
      </div>
      <span style={{ flex: 1, fontSize: 12, color: 'var(--muted)', minWidth: 120 }}>Captured by the Nexus desktop agent while clocked in.</span>
      {canRate && (
        <button className="secondary-btn" onClick={() => setRateOpen(true)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
          <SlidersHorizontal size={13} /> Rate apps &amp; URLs
        </button>
      )}
    </div>
    </>
  );

  if (err) return <div>{selector}<div style={{ ...CARD, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>{err}</div></div>;
  if (data === null) return <div>{selector}<LoadingState /></div>;
  if (data.totalSec === 0) return (
    <div>{selector}
      <div style={{ ...CARD, textAlign: 'center', padding: '52px 24px' }}>
        <Monitor size={32} style={{ color: 'var(--muted)', opacity: 0.4, marginBottom: 12 }} />
        <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--ink)', marginBottom: 6 }}>No activity yet</div>
        <p style={{ fontSize: 13, color: 'var(--muted)', maxWidth: 400, margin: '0 auto', lineHeight: 1.55 }}>
          App, website and activity insights appear here once the Nexus desktop agent is deployed to {isTeam ? "the team's computers" : "this person's computer"} and they're clocked in.
        </p>
      </div>
    </div>
  );

  return (
    <div style={{ fontFamily: 'var(--wk-font)' }}>
      {selector}

      {/* Hero - productivity ring + summary stats */}
      <div className="ti-fade" style={{ ...CARD, display: 'flex', gap: 26, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
        <Ring pct={data.prodPct} color="hsl(var(--color-green))" />
        <div style={{ flex: 1, display: 'flex', gap: 22, flexWrap: 'wrap', minWidth: 260 }}>
          <StatBlock icon={Clock} label="Tracked" value={fmtDur(data.totalSec)} accent="hsl(var(--color-blue))" />
          <StatBlock icon={Zap} label="Active" value={fmtDur(data.activeSec)} accent="var(--wk-brand)" bar={data.activePct} />
          <StatBlock icon={Coffee} label="Idle" value={fmtDur(data.idleSec)} accent="#b45309" bar={data.totalSec ? Math.round(data.idleSec * 100 / data.totalSec) : 0} />
          <StatBlock icon={Activity} label="Active rate" value={`${data.activePct}%`} accent="hsl(var(--color-purple))" />
        </div>
      </div>

      {/* Hourly activity strip */}
      <div className="ti-fade" style={{ ...CARD, marginBottom: 14, animationDelay: '.04s' }}>
        <div style={H}><Activity size={13} /> Activity through the day</div>
        <HourStrip hourly={data.hourly || []} />
      </div>

      {/* Productivity composition */}
      <div className="ti-fade" style={{ ...CARD, marginBottom: 14, animationDelay: '.08s' }}>
        <div style={H}><TrendingUp size={13} /> How the time breaks down</div>
        {/* 2px surface gaps between segments (dataviz spacer rule) */}
        <div style={{ display: 'flex', gap: 2, height: 22 }}>
          {(cats.productive + cats.neutral + cats.unproductive) === 0
            ? <div style={{ flex: 1, borderRadius: 6, background: 'var(--mist)' }} />
            : ['productive', 'neutral', 'unproductive'].map(k => {
              const w = (cats[k] / catTotal) * 100;
              return w > 0 ? <div key={k} className="ti-grow" title={`${rateOf(k).label}: ${fmtDur(cats[k])}`}
                style={{ width: `${w}%`, background: rateOf(k).c, borderRadius: 6 }} /> : null;
            })}
        </div>
        <div style={{ display: 'flex', gap: 20, marginTop: 12, flexWrap: 'wrap' }}>
          {['productive', 'neutral', 'unproductive'].map(k => (
            <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span style={{ width: 10, height: 10, borderRadius: 3, background: rateOf(k).c }} />
              <span style={{ color: 'var(--muted)', fontWeight: 600 }}>{rateOf(k).label}</span>
              <span style={{ fontWeight: 800 }}>{fmtDur(cats[k])}</span>
              <span style={{ color: 'var(--muted)', fontWeight: 600 }}>· {Math.round(cats[k] * 100 / catTotal)}%</span>
            </div>
          ))}
        </div>
      </div>

      {/* Top apps + top websites */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', gap: 14, marginBottom: 14 }}>
        <div className="ti-fade" style={{ ...CARD, animationDelay: '.1s' }}>
          <div style={H}><Monitor size={13} /> Top apps</div>
          {data.topApps.length === 0 ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>No app data.</div>
            : data.topApps.map(a => <ItemRow key={a.name} name={a.name} seconds={a.seconds} pct={a.pct} max={maxApp} rating={a.rating} />)}
        </div>
        <div className="ti-fade" style={{ ...CARD, animationDelay: '.14s' }}>
          <div style={H}><Globe size={13} /> Top websites</div>
          {data.topSites.length === 0 ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>No website data.</div>
            : data.topSites.map(a => <ItemRow key={a.name} name={a.name} seconds={a.seconds} pct={a.pct} max={maxSite} rating={a.rating} isSite />)}
        </div>
      </div>

      {/* Team leaderboard (team view only) */}
      {isTeam && (data.byMember || []).length > 0 && (
        <div className="ti-fade" style={{ ...CARD, marginBottom: 14 }}>
          <div style={H}><Trophy size={13} /> Team leaderboard</div>
          {data.byMember.map((m, i) => (
            <div key={m.email} className="ti-row" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px', margin: '0 -8px' }}>
              <span style={{ width: 20, textAlign: 'center', fontSize: 12, fontWeight: 800, color: i < 3 ? 'hsl(var(--color-gold))' : 'var(--muted)' }}>{i + 1}</span>
              <span style={{ width: 26, height: 26, flexShrink: 0, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, color: '#fff', background: `hsl(${hueOf(m.name)} 55% 50%)` }}>{initials(m.name)}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}>
                  <span style={{ fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</span>
                  <span style={{ fontWeight: 700, color: 'var(--ink)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{fmtDur(m.totalSec)}</span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <div style={{ flex: 1, height: 6, borderRadius: 99, background: 'var(--mist)', overflow: 'hidden' }}>
                    <div className="ti-grow" style={{ width: `${(m.totalSec / maxMember) * 100}%`, height: '100%', background: 'var(--wk-brand)', borderRadius: 99 }} />
                  </div>
                  <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 700, flexShrink: 0 }}>{m.activePct}% active · {m.prodPct}% prod.</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Idle, unusual and offline stretches for one person (Neil, 12/07/2026,
          agent_stretches.py) - plain rows, never a change to hours. */}
      {!isTeam && (data.stretches || []).length > 0 && (
        <section style={{ margin: '4px 0 18px' }}>
          <h3 style={{ margin: '0 0 6px', fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>Stretches</h3>
          <p style={{ margin: '0 0 6px', fontSize: 12, color: 'var(--muted)' }}>No activity, unusual activity (input on a machine-regular beat) and time the agent was offline. Hours are never changed by these.</p>
          {data.stretches.map(st => (
            <div key={`${st.kind}-${st.startedAt}`} style={{ display: 'flex', gap: 12, padding: '8px 0', borderTop: '1px solid var(--line)', fontSize: 13 }}>
              <span style={{ flex: 1, minWidth: 0, color: st.kind === 'unusual' ? 'hsl(var(--color-red))' : 'var(--ink)' }}>
                {STRETCH_WORDS[st.kind] || st.kind}, {st.localDate} {stretchTime(st.startedAt)} to {stretchTime(st.endedAt)}{st.open ? ', still going' : ''}
              </span>
              <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{fmtDur(st.seconds)}</span>
            </div>
          ))}
        </section>
      )}

      {/* Activity log - a chronological timeline of foreground app/window, each
          tagged productive/neutral/unproductive, with its duration. */}
      <div className="ti-fade" style={CARD}>
        <div style={{ ...H, marginBottom: 6 }}><Activity size={13} /> Activity log</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 12, fontSize: 11, color: 'var(--muted)', flexWrap: 'wrap' }}>
          {Object.entries(RATE).map(([k, v]) => (
            <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: v.c }} /> {v.label}
            </span>
          ))}
          <span style={{ marginLeft: 'auto', fontWeight: 700 }}>{data.log.length} events</span>
        </div>
        <div style={{ maxHeight: 460, overflowY: 'auto', margin: '0 -4px', paddingLeft: 2 }}>
          {data.log.map((l, i) => {
            const R = rateOf(l.category);
            const label = l.domain || l.title || l.app;
            const isLast = i === data.log.length - 1;
            return (
              <div key={i} className="ti-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '9px 8px', fontSize: 13 }}>
                <span style={{ color: 'var(--muted)', width: 46, flexShrink: 0, fontVariantNumeric: 'tabular-nums', paddingTop: 8 }}>{localTime(l.at)}</span>
                {/* timeline rail with a category-coloured node */}
                <span style={{ position: 'relative', width: 12, flexShrink: 0, alignSelf: 'stretch' }}>
                  <span style={{ position: 'absolute', left: 5, top: 0, bottom: isLast ? '50%' : -9, width: 2, background: 'var(--line)' }} />
                  <span style={{ position: 'absolute', left: 0, top: 8, width: 12, height: 12, borderRadius: '50%', background: R.c, boxShadow: '0 0 0 3px var(--card)' }} />
                </span>
                {/* app letter-avatar */}
                <span style={{ width: 30, height: 30, borderRadius: 8, flexShrink: 0, display: 'grid', placeItems: 'center', fontSize: 12, fontWeight: 800,
                  color: `hsl(${hueOf(l.app)},55%,32%)`, background: `hsl(${hueOf(l.app)},70%,93%)` }}>{initials(l.app)}</span>
                <span style={{ flex: 1, minWidth: 0, paddingTop: 1 }}>
                  <span style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                    {isTeam && <span style={{ fontWeight: 700, color: 'var(--wk-brand-ink)' }}>{l.name}</span>}
                    <span style={{ fontWeight: 800, color: 'var(--ink)' }}>{l.app}</span>
                    <span style={{ fontSize: 11, fontWeight: 700, color: R.c }}>{R.label}</span>
                  </span>
                  <span style={{ display: 'block', color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }} title={l.title}>{label}</span>
                </span>
                <span style={{ color: R.c, fontWeight: 800, flexShrink: 0, fontVariantNumeric: 'tabular-nums', paddingTop: 6 }}>{fmtDur(l.seconds)}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
