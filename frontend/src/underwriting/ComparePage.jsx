// Underwriting > Compare: every deal's base case in one table, so two
// opportunities can be weighed against each other. Click a heading to sort;
// a row opens the deal. Figures are each base scenario's, as last saved.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { LoadingState } from '../components/AsyncState';
import { Figure } from './charts';
import { DEAL_STATUSES, statusLabel } from './engine/defaults';
import { Pick } from './ui';
import { KindMark, VerdictIcon } from './marks';
import { compareSpec } from './viz/specs';
import { ERR, HINT, count, money, mult, pct, plural, problemOf, verdictTone, verdictWords } from './lib';

const OPEN = DEAL_STATUSES.filter((s) => s.open).map((s) => s.key);
const RANK = { pursue: 0, lower: 1, none: 2, pass: 3 };
const COLS = [
  { key: 'name', label: 'Deal', get: (d) => d.name.toLowerCase(), text: true },
  { key: 'verdict', label: 'Verdict', get: (d) => RANK[d.headline?.verdict || 'none'], text: true },
  { key: 'price', label: 'Price', get: (d) => d.headline?.price, show: (v) => money(v) },
  { key: 'totalCost', label: 'Total Cost', get: (d) => d.headline?.totalCost, show: (v) => money(v) },
  { key: 'equity', label: 'Equity', get: (d) => d.headline?.equity, show: (v) => money(v) },
  { key: 'psf', label: 'Cost a Sq Ft', get: (d) => (d.headline?.nrsf ? d.headline.totalCost / d.headline.nrsf : null), show: (v) => money(v, { cents: true }) },
  { key: 'noiY1', label: 'Year 1 NOI', get: (d) => d.headline?.noiY1, show: (v) => money(v) },
  { key: 'capIn', label: 'Going-In Cap', get: (d) => d.headline?.capIn, show: (v) => pct(v, 2) },
  { key: 'yoc', label: 'Yield on Cost', get: (d) => d.headline?.yoc, show: (v) => pct(v, 2) },
  { key: 'leveredIrr', label: 'Levered IRR', get: (d) => d.headline?.leveredIrr, show: (v) => pct(v) },
  { key: 'equityMultiple', label: 'Multiple', get: (d) => d.headline?.equityMultiple, show: (v) => mult(v) },
  { key: 'dscrMin', label: 'Lowest DSCR', get: (d) => d.headline?.dscrMin, show: (v) => mult(v) },
  { key: 'nrsf', label: 'Sq Ft', get: (d) => d.headline?.nrsf, show: (v) => count(v) },
];
// The figures worth seeing as a picture, one at a time (the Scenarios tab's list).
const PICTURED = [
  { key: 'leveredIrr', label: 'Levered IRR', fmt: 'pct' },
  { key: 'equityMultiple', label: 'Equity Multiple', fmt: 'x' },
  { key: 'profit', label: 'Profit', fmt: 'money' },
  { key: 'equity', label: 'Equity Needed', fmt: 'money' },
  { key: 'stabilizedNoi', label: 'Stabilized NOI', fmt: 'money' },
  { key: 'yoc', label: 'Yield on Cost', fmt: 'pct' },
  { key: 'totalCost', label: 'Total Cost', fmt: 'money' },
];

export default function ComparePage({ onOpen }) {
  const [deals, setDeals] = useState(null);
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const [sort, setSort] = useState({ key: 'leveredIrr', dir: -1 });
  const [pictured, setPictured] = useState('leveredIrr');
  useEffect(() => {
    let live = true;
    api.uwDeals().then((r) => { if (live) setDeals(r.deals || []); }).catch((e) => { if (live) setError(problemOf(e, "Couldn't load the deals.")); });
    return () => { live = false; };
  }, []);
  const rows = useMemo(() => {
    const col = COLS.find((c) => c.key === sort.key) || COLS[0];
    const list = (deals || []).filter((d) => all || OPEN.includes(d.status));
    const val = (d) => { const v = col.get(d); return v === null || v === undefined || Number.isNaN(v) ? null : v; };
    return list.slice().sort((a, b) => {
      const x = val(a); const y = val(b);
      if (x === null && y === null) return 0;
      if (x === null) return 1;            // a deal with no answer goes last either way
      if (y === null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
  }, [deals, all, sort]);
  // One bar a deal, the deals on screen in the table's own order.
  const picture = useMemo(() => {
    const def = PICTURED.find((d) => d.key === pictured) || PICTURED[0];
    return compareSpec(rows.map((d) => ({ label: d.name, value: d.headline?.[def.key] })), { title: `${def.label} by deal`, fmt: def.fmt, color: 's1' });
  }, [rows, pictured]);

  if (error) return <div style={ERR} role="alert">{error}</div>;
  if (!deals) return <LoadingState label="Loading deals" />;
  const closed = deals.length - deals.filter((d) => OPEN.includes(d.status)).length;
  const pick = (c) => setSort((s) => (s.key === c.key ? { key: c.key, dir: -s.dir } : { key: c.key, dir: c.text ? 1 : -1 }));
  return (
    <div className="uw-page">
      <div style={{ display: 'flex', gap: 16, alignItems: 'baseline', flexWrap: 'wrap', marginBottom: 6 }}>
        <div style={{ fontSize: 'var(--fs-read)', flex: 1, minWidth: 240 }}>
          {rows.length ? `${plural(rows.length, 'deal')} side by side, each on its base case.` : 'No deals to compare yet.'}
        </div>
        {closed > 0 && (
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 'var(--fs-body)' }}>
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Include Closed and Passed ({closed})
          </label>
        )}
      </div>
      {rows.length > 0 && (
        <div className="uw-scroll">
          <table className="uw-grid" data-testid="uw-compare">
            <thead>
              <tr>
                {COLS.map((c) => (
                  <th key={c.key} aria-sort={sort.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" onClick={() => pick(c)} style={{ background: 'none', border: 0, padding: 0, font: 'inherit', color: sort.key === c.key ? 'var(--ink)' : 'inherit', cursor: 'pointer' }}>
                      {c.label}{sort.key === c.key ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.id}>
                  <td style={{ paddingRight: 18 }}>
                    <span className="uw-namecell">
                      <KindMark kind={d.kind} size={28} />
                      <span style={{ minWidth: 0 }}>
                        <button type="button" className="uw-link" style={{ color: 'var(--ink)' }} onClick={() => onOpen(d.id)}>{d.name}</button>
                        {d.demo && <span style={{ color: 'var(--muted)' }}> - Demo</span>}
                        <div style={HINT}>{[statusLabel(d.status), [d.city, d.state].filter(Boolean).join(', ')].filter(Boolean).join(' - ')}</div>
                      </span>
                    </span>
                  </td>
                  <td style={{ color: verdictTone(d.headline?.verdict), textAlign: 'left', whiteSpace: 'nowrap' }}>
                    <span className="uw-verdict"><VerdictIcon verdict={d.headline?.verdict || 'none'} size={14} />{verdictWords(d.headline?.verdict, d.headline?.targetPrice)}</span>
                  </td>
                  {COLS.slice(2).map((c) => { const v = c.get(d); return <td key={c.key}>{v === null || v === undefined || Number.isNaN(v) ? '-' : c.show(v)}</td>; })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > 1 && (
        <div style={{ marginTop: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <span style={{ fontSize: 'var(--fs-body)', fontWeight: 600 }}>One Figure, Every Deal</span>
            <Pick value={pictured} options={PICTURED} ariaLabel="Figure to compare" onChange={setPictured} style={{ width: 180 }} />
          </div>
          <Figure spec={picture} maxWidth={640} empty="No deal has this figure yet." />
        </div>
      )}
      <div style={{ ...HINT, marginTop: 10 }}>To compare two ways of doing the same deal, open it and go to Scenarios.</div>
    </div>
  );
}
