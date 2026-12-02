// Operations > Pricing Review (Neil, 11/29/2026; mockup
// https://claude.ai/artifact/4TogNUiq6pdUgF9KW5RDQt): one line per unit type -
// our web rate, how full we are, what Miranda's rate plan says and where the
// competitors' web prices are - and a sheet from the right with each
// competitor's price and special.
//
// READ ONLY. Nothing here changes a rate, saves a proposal or reaches Cubby.
// Every figure comes from GET /facility-ops/pricing-review
// (ops_pricing_review.py); nothing is worked out in the browser. The plan and
// the market sit side by side and are never blended into one number.
//
// The screen is in the bar only while its switch is on (off by default,
// ops_pricing_switch.py); with it off the route answers 404.
//
// Look (Neil, 11/17/2026): a register - type, whitespace and hairlines. No
// tiles, cards per section, pills or colored bars; a state is plain colored
// text in the row's own line.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { formatDate } from '../lib/datetime';
import { FS } from '../lib/typeScale';
import { Modal } from '../tasks/components';
import { money } from './model';
import { kindText, rankText, summaryText } from './pricingReviewWords';

const dash = '-';
const $ = (c) => (c == null ? dash : money(c, { exact: true }));
const RED = 'hsl(var(--color-red))';
const GREEN = 'hsl(var(--color-green))';
const MUTED = 'var(--text-secondary)';
const LINE = '1px solid var(--border-color)';
const num = { textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' };
const cell = { padding: '10px 10px', borderBottom: LINE, verticalAlign: 'top', fontSize: FS.body };
const head = { ...cell, fontSize: FS.label, fontWeight: 600, color: MUTED, verticalAlign: 'bottom', whiteSpace: 'normal' };
const sub = { display: 'block', fontSize: FS.label, color: MUTED, whiteSpace: 'normal' };
const WEIGHTS = { HIGH: 'High', MODERATE: 'Moderate', LOW: 'Low', NONE: 'None' };

function PlanCell({ row }) {
  if (!row.plan?.applies) return <>{dash}<span style={sub}>Left to a person</span></>;
  const change = row.planChangeCents || 0;
  return (
    <>
      {$(row.plan.webCents)}
      <span style={{ ...sub, color: change > 0 ? GREEN : MUTED }}>
        {change > 0 ? `Raise ${$(change)}` : change < 0 ? `Lower ${$(-change)}` : 'No change'}
      </span>
    </>
  );
}

function MarketCell({ row }) {
  const m = row.market || {};
  if (row.marketThin) return <>{dash}<span style={sub}>{m.count ? '1 competitor, too few to read' : 'No competitor has this size and kind'}</span></>;
  return <>{$(m.median)}<span style={sub}>{$(m.low)} to {$(m.high)}, {m.count} competitors</span></>;
}

function PositionCell({ row }) {
  const pct = row.position?.vsMedianPct;
  if (pct == null) return <>{dash}</>;
  const words = pct > 0 ? `${pct}% above` : pct < 0 ? `${-pct}% below` : 'At the market';
  return <><span style={{ color: pct > 0 ? RED : 'inherit' }}>{words}</span><span style={sub}>{rankText(row.position)}</span></>;
}

function specialLines(c) {
  const lines = [...(c.applied || []), ...(c.inWebPrice || []).map(() => 'Already in the web price')];
  if ((c.notApplied || []).length) lines.push('Length not stated, not applied');
  return [...new Set(lines)];
}

function Detail({ row }) {
  const m = row.market || {};
  const h3 = { margin: '18px 0 6px', fontSize: FS.title, fontWeight: 600 };
  const p = { margin: 0, fontSize: FS.body, lineHeight: 1.55 };
  return (
    <div data-testid="pricing-review-detail" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <p style={p}>
        {kindText(row)}. {row.rented} of {row.total} rented. Web rate {$(row.sellCents)}, standard rate {$(row.standardCents)}
        {row.walkInCents != null ? `, walk-in rate ${$(row.walkInCents)}` : ''}.
      </p>

      <h3 style={h3}>The Rate Plan</h3>
      <p style={p}>{row.plan?.reason}{row.plan?.applies ? <> That is <strong>{$(row.plan.webCents)}</strong> to the half dollar.</> : null}</p>

      <h3 style={h3}>The Market</h3>
      {m.competitors?.length ? (
        <>
          <p style={p}>
            {row.marketThin
              ? 'Too few competitors have this size and kind to read a market.'
              : <>The weighted web price is <strong>{$(m.median)}</strong>, and {$(m.netMedian)} after specials. {rankText(row.position)}.</>}
          </p>
          <div className="nx-fill" style={{ overflowX: 'auto', marginTop: 8 }}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={{ ...head, textAlign: 'left', paddingLeft: 0 }}>Competitor</th>
                  <th style={{ ...head, textAlign: 'left' }}>Weight</th>
                  <th style={{ ...head, ...num, whiteSpace: 'normal' }}>Web Price</th>
                  <th style={{ ...head, ...num, whiteSpace: 'normal' }}>In-Store</th>
                  <th style={{ ...head, textAlign: 'left' }}>Special</th>
                  <th style={{ ...head, ...num, whiteSpace: 'normal' }}>After Special</th>
                  <th style={{ ...head, ...num, whiteSpace: 'normal', paddingRight: 0 }}>Collected</th>
                </tr>
              </thead>
              <tbody>
                {m.competitors.map((c) => (
                  <tr key={c.store}>
                    <td style={{ ...cell, paddingLeft: 0 }}>{c.competitor}</td>
                    <td style={cell}>{WEIGHTS[c.weight] || c.weight}{c.counts ? '' : <span style={sub}>Not counted</span>}</td>
                    <td style={{ ...cell, ...num }}>
                      {$(c.webCents)}
                      {c.listings > 1 ? <span style={sub}>{c.listings} listings, up to {$(c.webHighCents)}</span> : null}
                    </td>
                    <td style={{ ...cell, ...num }}>{$(c.regularCents)}</td>
                    <td style={cell}>
                      {c.special || <span style={{ color: MUTED }}>None</span>}
                      {specialLines(c).map((line) => <span key={line} style={sub}>{line}</span>)}
                    </td>
                    <td style={{ ...cell, ...num }}>{$(c.netCents)}</td>
                    <td style={{ ...cell, ...num, paddingRight: 0 }}>{formatDate(c.day)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : <p style={{ ...p, color: MUTED }}>No competitor has this size and kind on file.</p>}

      {m.otherKinds?.length ? (
        <>
          <h3 style={h3}>Same Size, Another Kind</h3>
          <div>
            {m.otherKinds.map((o) => (
              <div key={o.store} style={{ padding: '8px 0', borderTop: LINE, fontSize: FS.body }}>
                {o.competitor} has this size from {$(o.webCents)}, {kindText({ climate: o.climate, drive_up: o.driveUp }).toLowerCase()}.
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

export default function PricingReview({ facility }) {
  const fid = facility?.id || '';
  // What was loaded is kept with the facility and the try it belongs to, so a
  // new facility (or Retry) reads as loading without an effect resetting state.
  const [tries, setTries] = useState(0);
  const want = `${fid}:${tries}`;
  const [loaded, setLoaded] = useState({ key: '', status: 'loading', data: null });
  const [pickedRow, setPickedRow] = useState({ key: '', row: null });
  const state = loaded.key === want ? loaded : { status: 'loading', data: null };
  const picked = pickedRow.key === want ? pickedRow.row : null;
  const setPicked = (row) => setPickedRow({ key: want, row });
  const load = useCallback(() => setTries((n) => n + 1), []);

  useEffect(() => {
    if (!fid) return undefined;
    let on = true;
    Promise.resolve()
      .then(() => api.getOpsPricingReview(fid))
      .then((data) => { if (on) setLoaded({ key: want, status: 'ready', data }); })
      .catch((err) => {
        console.error('Pricing Review: could not load', err);
        if (on) setLoaded({ key: want, status: 'error', data: null });
      });
    return () => { on = false; };
  }, [fid, want]);

  if (!fid) return <p className="ops-note" style={{ margin: 0 }}>Pick a facility to see its pricing review.</p>;
  if (state.status === 'loading') return <div data-testid="pricing-review-loading"><SkeletonBlocks count={3} height={120} /></div>;
  if (state.status === 'error') return <ErrorBanner message="Couldn't load the pricing review." onRetry={load} />;

  const { rows = [], summary, listings } = state.data || {};
  return (
    <div data-testid="pricing-review" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <p style={{ margin: 0, fontSize: FS.title, lineHeight: 1.5, maxWidth: '100ch' }}>{summaryText(summary, listings)}</p>
      <p className="ops-note" style={{ margin: 0 }}>This screen only reads. Nothing on it changes a rate in Nexus or in Cubby.</p>
      {summary?.ambiguous?.length ? (
        <p className="ops-note" style={{ margin: 0 }}>
          Left out because two Cubby pricing groups share the name: {summary.ambiguous.join(', ')}.
        </p>
      ) : null}
      {rows.length ? (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead>
              <tr>
                <th style={{ ...head, textAlign: 'left', paddingLeft: 0 }}>Unit Type</th>
                <th style={{ ...head, ...num, whiteSpace: 'normal' }}>Rented</th>
                <th style={{ ...head, ...num, whiteSpace: 'normal' }}>Our Web Rate</th>
                <th style={{ ...head, ...num, whiteSpace: 'normal' }}>Rate Plan Says</th>
                <th style={{ ...head, ...num, whiteSpace: 'normal' }}>Market, Web</th>
                <th style={{ ...head, ...num, whiteSpace: 'normal' }}>After Specials</th>
                <th style={{ ...head, ...num, whiteSpace: 'normal', paddingRight: 0 }}>Where We Sit</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td style={{ ...cell, paddingLeft: 0, minWidth: 200 }}>
                    <button type="button" onClick={() => setPicked(r)}
                      style={{ background: 'none', border: 0, padding: 0, font: 'inherit', fontWeight: 600, color: 'inherit', textAlign: 'left', cursor: 'pointer' }}>
                      {r.name}
                    </button>
                    <span style={sub}>{kindText(r)}</span>
                  </td>
                  <td style={{ ...cell, ...num }}>{r.rented} of {r.total}<span style={sub}>{r.plan?.occupancyPct != null ? `${r.plan.occupancyPct}%` : ''}</span></td>
                  <td style={{ ...cell, ...num }}>{$(r.sellCents)}</td>
                  <td style={{ ...cell, ...num }}><PlanCell row={r} /></td>
                  <td style={{ ...cell, ...num }}><MarketCell row={r} /></td>
                  <td style={{ ...cell, ...num }}>{r.marketThin ? dash : $(r.market?.netMedian)}</td>
                  <td style={{ ...cell, ...num, paddingRight: 0 }}><PositionCell row={r} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="ops-note" style={{ margin: 0 }}>No unit types with units at this facility.</p>}
      {picked ? (
        <Modal title={picked.name} onClose={() => setPicked(null)}>
          <Detail row={picked} />
        </Modal>
      ) : null}
    </div>
  );
}
