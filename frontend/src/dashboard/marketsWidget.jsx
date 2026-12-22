// Markets & Rates (Neil, 12/21/2026: "real relevant financial metrics for real
// estate developers and people that need to see how the overall stock market
// is doing"). One read, `GET /markets` (backend/markets.py): the US rates a
// loan is priced from (New York Fed, US Treasury, Freddie Mac - public, free,
// no key) and the index levels (only when the server has a market data key).
// Read only, nothing stored; the 11/17 look - rows and hairlines, a change is
// colored words, never a tile or a pill.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { cleanMarkets } from '../lib/marketRates';
import { formatDate, formatTime } from '../lib/datetime';
import { DashCard } from './widgets.jsx';
import { noteStyle } from './workdayWidgets.jsx';

const pct = (n) => `${Number(n).toFixed(2)}%`;
// A rate moves in basis points; up is not "good", so it stays a muted word.
const bp = (now, prev) => {
  if (now == null || prev == null) return '';
  const d = Math.round((now - prev) * 100);
  return d === 0 ? 'unchanged' : `${d > 0 ? '+' : ''}${d} bp`;
};
const level = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// The server's answer as rows. Pure, so the words are tested once.
export function marketRows(raw) {
  const data = cleanMarkets(raw);
  const r = data.rates;
  const rates = [];
  if (r.fedFunds) rates.push({ key: 'ff', label: 'Fed Funds Target', value: `${r.fedFunds.low.toFixed(2)}-${pct(r.fedFunds.high)}`, sub: r.fedFunds.effective != null ? `Effective ${pct(r.fedFunds.effective)}` : '' });
  if (r.sofr) rates.push({ key: 'sofr', label: 'SOFR', value: pct(r.sofr.pct), change: bp(r.sofr.pct, r.sofr.prev), sub: r.sofr.avg30 != null ? `30-day average ${pct(r.sofr.avg30)}` : '' });
  if (r.prime) rates.push({ key: 'prime', label: 'Prime', value: pct(r.prime.pct), sub: 'Fed funds top + 3.00%' });
  for (const [k, label] of [['t2', '2-Year Treasury'], ['t5', '5-Year Treasury'], ['t10', '10-Year Treasury']]) {
    if (r[k]) rates.push({ key: k, label, value: pct(r[k].pct), change: bp(r[k].pct, r[k].prev) });
  }
  if (r.mortgage30) rates.push({ key: 'm30', label: '30-Year Mortgage', value: pct(r.mortgage30.pct), change: bp(r.mortgage30.pct, r.mortgage30.prev), sub: r.mortgage30.asOf ? `Weekly, ${formatDate(r.mortgage30.asOf)}` : 'Weekly' });

  let curve = '';
  if (r.t10 && r.t2) {
    const s = Math.round((r.t10.pct - r.t2.pct) * 100);
    curve = s >= 0
      ? `The yield curve is normal: the 10-Year is ${s} bp over the 2-Year.`
      : `The yield curve is inverted: the 10-Year is ${-s} bp under the 2-Year.`;
  }

  const m = data.markets;
  const markets = (m.quotes || []).map((q) => ({
    key: q.symbol, label: q.name, value: level(q.price),
    change: q.changePct == null ? '' : `${q.changePct > 0 ? '+' : ''}${q.changePct.toFixed(2)}%`,
    up: q.changePct > 0, down: q.changePct < 0,
  }));
  const missing = data.missing.length ? `Not read just now: ${data.missing.join(', ')}.` : (data.stale ? 'Showing the last rates read; the sources did not answer just now.' : '');
  return { rates, curve, markets, marketsOn: !!m.enabled, ratesAsOf: data.asOf.rates, marketsAt: m.at || null, missing };
}

function Row({ row, market }) {
  const color = market ? (row.up ? 'var(--ok-fg, #15803d)' : row.down ? 'var(--bad-fg, #dc2626)' : 'var(--muted)') : 'var(--muted)';
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, padding: '6px 0', borderTop: '1px solid var(--line)' }}>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{row.label}</span>
        {row.sub && <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{row.sub}</span>}
      </span>
      <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{row.value}</span>
      <span style={{ width: 64, textAlign: 'right', fontSize: 12, color, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{row.change}</span>
    </div>
  );
}

const heading = { fontSize: 13, fontWeight: 700, color: 'var(--ink)', margin: '4px 0 4px' };

export function MarketsWidget() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    const load = () => api.markets().then((d) => { if (live) { setData(d); setError(''); } })
      .catch((e) => { if (live) setError(e?.message || 'Rates could not be read right now.'); });
    load();
    const t = setInterval(load, 60_000);   // the server caches; this only picks up what it has
    return () => { live = false; clearInterval(t); };
  }, []);

  const v = data && marketRows(data);
  if (!v || (!v.rates.length && !v.markets.length)) {
    return <DashCard title="Markets & Rates"><div style={noteStyle}>{error || (data ? 'Rates could not be read right now. They will show here as soon as the sources answer.' : 'Reading today\'s rates...')}</div></DashCard>;
  }
  const foot = [
    v.ratesAsOf && `Rates as of ${formatDate(v.ratesAsOf)}`,
    v.marketsAt && `Markets ${formatTime(new Date(v.marketsAt * 1000))}`,
  ].filter(Boolean).join(' · ');

  return (
    <DashCard title="Markets & Rates">
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', columnGap: 28, alignContent: 'start' }}>
        <div>
          <div style={heading}>Rates</div>
          {v.rates.map((r) => <Row key={r.key} row={r} />)}
        </div>
        <div>
          <div style={heading}>Markets</div>
          {v.marketsOn
            ? v.markets.map((r) => <Row key={r.key} row={r} market />)
            : <div style={{ fontSize: 12, color: 'var(--muted)', padding: '6px 0', borderTop: '1px solid var(--line)' }}>Index levels show once a market data key is set up.</div>}
          {v.curve && <><div style={{ ...heading, marginTop: 14 }}>Yield Curve</div><div style={{ fontSize: 13, color: 'var(--ink)', padding: '6px 0', borderTop: '1px solid var(--line)', lineHeight: 1.5 }}>{v.curve}</div></>}
        </div>
      </div>
      {v.missing && <div style={{ fontSize: 12, color: 'var(--muted)', paddingTop: 6 }}>{v.missing}</div>}
      {foot && <div style={{ fontSize: 12, color: 'var(--muted)', paddingTop: 8, marginTop: 4, borderTop: '1px solid var(--line)' }}>{foot}</div>}
    </DashCard>
  );
}

export default MarketsWidget;
