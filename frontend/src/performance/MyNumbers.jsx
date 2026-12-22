// My Numbers (Neil, Oct 29 2026: "it needs to provide some real metrics from
// Nexus"): a row of tiles from what Nexus already records - arrival, hours,
// time sheets, tasks, tickets, training - for This Month, This Quarter,
// This Year, All Time (from their start date, three years at most) or
// This Review. Nobody types them; a number that does not apply to the person
// is not shown (backend/perf_metrics.py).
import { useEffect, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { api } from '../api';
import { SkeletonBlocks, ErrorBanner } from '../components/AsyncState';
import { formatDate } from '../lib/datetime';
import { tenureLabel } from '../lib/workdayStats';
import { offlineRead } from '../lib/offline/read';
import { PERIODS, card, cardHead, HD, muted } from './lib';

// Time With Us (Neil, 11/08/2026: moved here from the Workday Overview tile):
// one quiet line under My Numbers' head on the self view - "With us since
// MM/DD/YYYY · 2.7y", from the start date on the person's HR record, the
// same figure the tile showed. Nothing without a start date.
function WithUs() {
  const [since, setSince] = useState('');
  useEffect(() => {
    let live = true;
    offlineRead('myhr:profile', () => api.myHrProfile()).then(p => { if (live) setSince(p?.startDate || ''); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const tenure = tenureLabel(since);
  if (!tenure) return null;
  return <div data-with-us style={{ ...muted, marginTop: -6, marginBottom: 10 }}>With us since {formatDate(since)} · {tenure}</div>;
}

export function Segmented({ value, onChange, options, label }) {
  return (
    <div role="tablist" aria-label={label} style={{ display: 'inline-flex', padding: 3, borderRadius: 10, background: 'var(--mist)', gap: 2, maxWidth: '100%', overflowX: 'auto' }}>
      {options.map(o => (
        <button key={o.key} type="button" role="tab" aria-selected={value === o.key} onClick={() => onChange(o.key)}
          style={{ padding: '6px 12px', minHeight: 32, borderRadius: 8, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
            fontWeight: 600, whiteSpace: 'nowrap', background: value === o.key ? 'var(--card)' : 'transparent',
            color: value === o.key ? 'var(--ink)' : 'var(--muted)', boxShadow: value === o.key ? 'var(--wk-shadow)' : 'none' }}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function NumberTiles({ metrics }) {
  const shown = (metrics || []).filter(m => m.available);
  if (!shown.length) return <div style={{ ...muted, padding: '4px 2px' }}>No numbers yet - they fill in as Nexus records shifts, time sheets, tasks, tickets and training.</div>;
  // Rows, not boxed tiles (UI pass, 12/02/2026 - the no-rectangle rule): the
  // name and what it counts on the left, the figure on the right, hairlines
  // between; two columns when there is room for them.
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 320px), 1fr))', columnGap: 40, maxWidth: 1000 }}>
      {shown.map(m => (
        <div key={m.key} title={m.description} data-metric={m.key}
          style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', columnGap: 16, alignItems: 'baseline', padding: '10px 0', borderTop: '1px solid var(--line)', minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>{m.label}</div>
          <div style={{ fontSize: 18, fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', textAlign: 'right' }}>{m.display}</div>
          {m.detail && <div style={{ ...muted, fontSize: 13, gridColumn: '1 / -1', marginTop: 1 }}>{m.detail}</div>}
        </div>
      ))}
    </div>
  );
}

// `email` ''= me. `start`/`end` fix the period (the review form); else the
// person picks This Month / This Quarter / This Year / All Time / This Review.
export default function MyNumbers({ email = '', start = '', end = '', title = 'My Numbers', bare = false, initialPeriod = 'quarter' }) {
  const fixed = !!(start && end);
  const [period, setPeriod] = useState(initialPeriod);
  // Each answer remembers the request it answers, so switching the period
  // shows the skeleton again rather than the last period's numbers.
  const want = `${email}|${period}|${fixed ? `${start}|${end}` : ''}`;
  const [got, setGot] = useState({ key: '', data: null, err: '' });
  useEffect(() => {
    let live = true;
    api.perfScorecard({ email, period, start: fixed ? start : '', end: fixed ? end : '' })
      .then(r => { if (live) setGot({ key: want, data: r, err: '' }); })
      .catch(e => { if (live) setGot({ key: want, data: null, err: e?.message || 'Could not load the numbers.' }); });
    return () => { live = false; };
  }, [email, period, start, end, fixed, want]);
  const out = got.key === want ? got.data : null;
  const err = got.key === want ? got.err : '';
  const body = err ? <ErrorBanner message={err} /> : !out ? <SkeletonBlocks count={1} height={72} /> : <NumberTiles metrics={out.metrics} />;
  const span = out?.period ? `${formatDate(out.period.start)} to ${formatDate(out.period.readTo || out.period.end)}` : '';
  if (bare) {
    return (
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
        {span && <div style={{ ...muted, fontSize: 12 }}>{span}</div>}
        {body}
      </div>
    );
  }
  return (
    <section style={card} aria-label={title}>
      <div style={cardHead}>
        <span className="wkc-chip"><BarChart3 size={14} /></span>
        <span style={HD}>{title}</span>
        {span && <span style={{ ...muted, fontSize: 12 }}>{span}</span>}
        {!fixed && <span style={{ marginLeft: 'auto' }}><Segmented value={period} onChange={setPeriod} options={PERIODS} label="Period" /></span>}
      </div>
      {!email && <WithUs />}
      {body}
    </section>
  );
}
