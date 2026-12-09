// Underwriting finance math: payment, IRR, NPV and the spend / lease-up
// curves. Pure functions, monthly periods throughout; a rate is annualized
// only when it is shown.

/** Level payment on `pv` at periodic rate `r` over `n` periods. */
export function pmt(pv, r, n) {
  if (!(n > 0)) return 0;
  if (!r) return pv / n;
  return (pv * r) / (1 - (1 + r) ** -n);
}

/** Present value of `cfs` (index 0 = today) at periodic rate `r`. */
export function npv(r, cfs) {
  let v = 0;
  for (let t = 0; t < cfs.length; t += 1) if (cfs[t]) v += cfs[t] / (1 + r) ** t;
  return v;
}

/**
 * Periodic IRR of `cfs` by bisection, or null when there is none to find
 * (no money out, no money back, or no sign change between -99% and +100% a
 * period). Bisection never wanders off the way Newton does on a lumpy series.
 */
export function irr(cfs) {
  let neg = false; let pos = false;
  for (const c of cfs) { if (c < 0) neg = true; else if (c > 0) pos = true; }
  if (!neg || !pos) return null;
  let lo = -0.99; let hi = 1;
  let flo = npv(lo, cfs); let fhi = npv(hi, cfs);
  if (flo * fhi > 0) return null;
  for (let k = 0; k < 200; k += 1) {
    const mid = (lo + hi) / 2;
    const f = npv(mid, cfs);
    if (Math.abs(f) < 1e-7 || hi - lo < 1e-12) return mid;
    if (f * flo > 0) { lo = mid; flo = f; } else hi = mid;
  }
  return (lo + hi) / 2;
}

/** A monthly rate as a yearly one (and null stays null). */
export const annualize = (rm) => (rm === null || rm === undefined ? null : (1 + rm) ** 12 - 1);
/** A yearly rate as the monthly rate that compounds to it. */
export const monthlyOf = (ra) => (1 + ra) ** (1 / 12) - 1;

/** Annualized IRR of a monthly series, or null. */
export const irrAnnual = (monthly) => annualize(irr(monthly));

// Cumulative share done at progress x (0..1), by curve name. Used for
// construction spend and for lease-up.
export const CURVES = {
  straight: (x) => x,
  linear: (x) => x,
  s_curve: (x) => 0.5 * (1 - Math.cos(Math.PI * x)),
  front: (x) => 1 - (1 - x) ** 2,
  back: (x) => x ** 2,
};
export function curveAt(name, x) {
  const f = CURVES[name] || CURVES.straight;
  return f(Math.min(1, Math.max(0, x)));
}

/** The weights of a spend over `n` months on a curve; they add up to 1. */
export function spreadWeights(name, n) {
  const months = Math.max(1, Math.round(n));
  const out = [];
  for (let k = 1; k <= months; k += 1) out.push(curveAt(name, k / months) - curveAt(name, (k - 1) / months));
  return out;
}

/** The largest loan whose yearly debt service stays within noi / dscr. */
export function maxLoanForDscr({ noi, dscr, ratePct, amortYears, interestOnly = false }) {
  if (!(noi > 0) || !(dscr > 0)) return 0;
  const ds = noi / dscr;
  const r = (Number(ratePct) || 0) / 100 / 12;
  if (interestOnly || !(amortYears > 0)) return r > 0 ? ds / 12 / r : Infinity;
  const n = Math.round(amortYears * 12);
  const perDollar = pmt(1, r, n) * 12;
  return perDollar > 0 ? ds / perDollar : Infinity;
}

export const sum = (arr, from = 0, to = arr.length) => {
  let s = 0;
  for (let k = Math.max(0, from); k < Math.min(arr.length, to); k += 1) s += arr[k] || 0;
  return s;
};
