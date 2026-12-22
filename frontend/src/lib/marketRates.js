// Today's US rates for any screen (12/21/2026): ONE read of GET /markets per
// page load, shared by every caller - the Dashboard's Markets & Rates tile,
// Underwriting's Capital tab and Accounting's Loans. Read only, never stored
// on a record.
import { useEffect, useState } from 'react';
import { api } from '../api';

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const RATE_KEYS = ['sofr', 'prime', 't2', 't5', 't10', 'mortgage30'];

/** The server's answer with every figure checked: a rate whose `pct` is not a
 *  number is dropped, a stray `prev` / `avg30` is dropped, a quote with no
 *  price is dropped. Every screen reads this, so a bad answer can only mean
 *  fewer rows - never a crash. */
export function cleanMarkets(d) {
  const r = d && typeof d.rates === 'object' && d.rates ? d.rates : {};
  const rates = {};
  for (const k of RATE_KEYS) {
    const x = r[k];
    if (!x || !fin(x.pct)) continue;
    rates[k] = { pct: x.pct, ...(fin(x.prev) ? { prev: x.prev } : {}), ...(fin(x.avg30) ? { avg30: x.avg30 } : {}),
      ...(typeof x.asOf === 'string' ? { asOf: x.asOf } : {}) };
  }
  const ff = r.fedFunds;
  if (ff && fin(ff.low) && fin(ff.high)) rates.fedFunds = { low: ff.low, high: ff.high, ...(fin(ff.effective) ? { effective: ff.effective } : {}) };
  const m = d?.markets || {};
  const quotes = (Array.isArray(m.quotes) ? m.quotes : []).filter((q) => q && fin(q.price) && q.symbol)
    .map((q) => ({ symbol: String(q.symbol), name: String(q.name || q.symbol), price: q.price, changePct: fin(q.changePct) ? q.changePct : null }));
  return {
    asOf: { rates: typeof d?.asOf?.rates === 'string' ? d.asOf.rates : '' },
    rates,
    missing: Array.isArray(d?.missing) ? d.missing.map(String) : [],
    stale: !!d?.stale,
    markets: { enabled: !!m.enabled, quotes, asOf: typeof m.asOf === 'string' ? m.asOf : '' },
    refiSpreadPct: fin(d?.refiSpreadPct) && d.refiSpreadPct >= 0 && d.refiSpreadPct <= 10 ? d.refiSpreadPct : 2,
  };
}

// One read shared by the page, read again after 30 minutes (a tab left open all day).
const FRESH_MS = 30 * 60 * 1000;
let pending = null;
let readAt = 0;
export function readMarkets() {
  if (!pending || Date.now() - readAt > FRESH_MS) {
    readAt = Date.now();
    // Inside a promise: a read that throws at once must not take the screen down with it.
    pending = Promise.resolve().then(() => api.markets()).then(cleanMarkets).catch((e) => { pending = null; throw e; });
  }
  return pending;
}

/** `rates` from GET /markets, or null while it loads or when it cannot be read. */
export function useMarketRates() {
  const [rates, setRates] = useState(null);
  useEffect(() => {
    let live = true;
    readMarkets().then((d) => { if (live) setRates(Object.keys(d.rates).length ? { ...d.rates, asOf: d.asOf.rates, refiSpreadPct: d.refiSpreadPct } : null); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return rates;
}

/** "148 bp over today's 10-Year (5.02%)" - a typed rate against an index. */
export function spreadWords(ratePct, base, label) {
  const n = Number(ratePct);
  if (ratePct == null || ratePct === '' || !Number.isFinite(n) || !fin(base?.pct)) return '';
  const bp = Math.round((n - base.pct) * 100);
  const side = bp >= 0 ? `${bp} bp over` : `${-bp} bp under`;
  return `${side} today's ${label} (${base.pct.toFixed(2)}%)`;
}
