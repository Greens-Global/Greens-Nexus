// Sheets formulas: the real estate math (Neil, 12/01/2026) - returns (IRR,
// XIRR, MIRR, NPV, XNPV), a loan payment split into interest and principal
// (IPMT, PPMT, CUMIPMT, CUMPRINC), SLN, EFFECT, NOMINAL and SUBTOTAL. Every
// answer follows Excel: the same arguments, the same signs (money paid out is
// negative), the same errors. functions.js hands over its own helpers, so
// there is one PMT and one FV in the engine.
import { isErr, err, Rng, Arr, hooks } from './values.js';

const NUM = () => err('#NUM!');
const DIV0 = () => err('#DIV/0!');
const NA = () => err('#N/A');

/** The numbers of a cash-flow argument, in order: numbers in a range, anything numeric typed in. */
function flows(arg, num) {
  if (!(arg instanceof Rng)) return [num(arg)];
  const out = [];
  for (const v of arg.flat()) {
    if (isErr(v)) throw v;
    if (typeof v === 'number') out.push(v);
  }
  return out;
}
/** Every cell of a range argument as a number, blanks kept as 0 - XNPV and XIRR pair values with dates by position. */
function paired(arg, num) {
  if (!(arg instanceof Rng)) return [num(arg)];
  return arg.flat().map((v) => { if (isErr(v)) throw v; if (typeof v === 'string' || typeof v === 'boolean') throw err('#VALUE!'); return v == null ? 0 : v; });
}
const bothSigns = (list) => list.some((x) => x > 0) && list.some((x) => x < 0);

/**
 * The rate where f(rate) = 0: Newton from the guess (Excel's own method, so
 * the same root is found when there are several), then a bracketed search
 * when Newton leaves the field. Excel gives up with #NUM! too.
 */
function solveRate(f, guess) {
  let r = guess;
  for (let k = 0; k < 60; k += 1) {
    const y = f(r);
    if (!Number.isFinite(y)) break;
    if (Math.abs(y) < 1e-9) return r;
    const h = Math.max(1e-7, Math.abs(r) * 1e-7);
    const d = (f(r + h) - y) / h;
    if (!d || !Number.isFinite(d)) break;
    const nr = r - y / d;
    if (!Number.isFinite(nr) || nr <= -1) break;
    if (Math.abs(nr - r) < 1e-11) return nr;
    r = nr;
  }
  // Newton failed: look for a sign change between -99.99% and 1,000,000% and close in on it.
  let lo = -0.9999, ylo = f(lo);
  for (let hi = -0.99; hi <= 1e4; hi = hi < 1 ? hi + 0.01 : hi * 1.5) {
    const yhi = f(hi);
    if (Number.isFinite(ylo) && Number.isFinite(yhi) && ylo * yhi <= 0) {
      let a = lo, b = hi, ya = ylo;
      for (let k = 0; k < 200; k += 1) {
        const m = (a + b) / 2, ym = f(m);
        if (Math.abs(ym) < 1e-9 || b - a < 1e-12) return m;
        if (ya * ym <= 0) b = m; else { a = m; ya = ym; }
      }
      return (a + b) / 2;
    }
    lo = hi; ylo = yhi;
  }
  return null;
}

const npvOf = (rate, list) => list.reduce((s, v, i) => s + v / (1 + rate) ** (i + 1), 0);
const xnpvOf = (rate, values, days) => values.reduce((s, v, i) => s + v / (1 + rate) ** ((days[i] - days[0]) / 365), 0);

// SUBTOTAL's function numbers (101-111 are the same eleven, hidden rows left out).
const SUBTOTAL_FN = { 1: 'AVERAGE', 2: 'COUNT', 3: 'COUNTA', 4: 'MAX', 5: 'MIN', 6: 'PRODUCT', 7: 'STDEV.S', 8: 'STDEV.P', 9: 'SUM', 10: 'VAR.S', 11: 'VAR.P' };
const isSubtotalCell = (cell) => typeof cell?.f === 'string' && /^=\s*SUBTOTAL\s*\(/i.test(cell.f);

/** The finance functions and their formula-bar hints, built on functions.js's own helpers. */
export function financeFns({ FN, num, int, opt, pmt, fvOf }) {
  /** Interest in one payment (Excel's IPMT; the payment is worked out without rounding). */
  const ipmt = (rate, per, nper, pv, fv, type) => {
    const p = pmt(rate, nper, pv, fv, type);
    if (per === 1) return type === 1 ? 0 : -pv * rate;
    return (type === 1 ? fvOf(rate, per - 2, p, pv, 1) - p : fvOf(rate, per - 1, p, pv, 0)) * rate;
  };
  /** CUMIPMT and CUMPRINC share Excel's argument rules. */
  const cumArgs = (a) => {
    const rate = num(a[0]), nper = num(a[1]), pv = num(a[2]), start = Math.trunc(num(a[3])), end = Math.trunc(num(a[4])), type = Math.trunc(num(a[5]));
    if (rate <= 0 || nper <= 0 || pv <= 0 || start < 1 || end < 1 || start > end || end > nper || (type !== 0 && type !== 1)) throw NUM();
    return { rate, nper, pv, start, end, type };
  };

  const fns = {
    NPV: (a) => {
      const rate = num(a[0]);
      if (rate === -1) return DIV0();
      const list = [];
      for (const x of a.slice(1)) list.push(...flows(x, num));
      return npvOf(rate, list);
    },
    IRR: (a) => {
      const list = flows(a[0], num);
      if (!bothSigns(list)) return NUM();
      const guess = a[1] != null ? num(a[1]) : 0.1;
      if (guess <= -1) return NUM();
      const r = solveRate((x) => list.reduce((s, v, i) => s + v / (1 + x) ** i, 0), guess);
      return r == null ? NUM() : r;
    },
    XNPV: (a) => {
      const rate = num(a[0]), values = paired(a[1], num), days = paired(a[2], num).map(Math.floor);
      if (values.length !== days.length || !values.length) return NUM();
      if (rate <= -1 || days.some((d) => d < days[0])) return NUM();
      return xnpvOf(rate, values, days);
    },
    XIRR: (a) => {
      const values = paired(a[0], num), days = paired(a[1], num).map(Math.floor);
      if (values.length !== days.length || !bothSigns(values)) return NUM();
      if (days.some((d) => d < days[0])) return NUM();
      const guess = a[2] != null ? num(a[2]) : 0.1;
      if (guess <= -1) return NUM();
      const r = solveRate((x) => xnpvOf(x, values, days), guess);
      return r == null ? NUM() : r;
    },
    MIRR: (a) => {
      const list = flows(a[0], num), finance = num(a[1]), reinvest = num(a[2]);
      const n = list.length;
      if (!bothSigns(list)) return DIV0();
      if (finance === -1 || reinvest === -1 || n < 2) return DIV0();
      const paid = npvOf(finance, list.map((v) => (v < 0 ? v : 0))) * (1 + finance);
      const earned = npvOf(reinvest, list.map((v) => (v > 0 ? v : 0))) * (1 + reinvest) ** n;
      return (-earned / paid) ** (1 / (n - 1)) - 1;
    },
    IPMT: (a) => {
      const rate = num(a[0]), per = num(a[1]), nper = num(a[2]), pv = num(a[3]), fv = num(opt(a[4], 0)), type = num(opt(a[5], 0)) ? 1 : 0;
      if (per < 1 || per > nper || nper <= 0) return NUM();
      return ipmt(rate, per, nper, pv, fv, type);
    },
    PPMT: (a) => {
      const rate = num(a[0]), per = num(a[1]), nper = num(a[2]), pv = num(a[3]), fv = num(opt(a[4], 0)), type = num(opt(a[5], 0)) ? 1 : 0;
      if (per < 1 || per > nper || nper <= 0) return NUM();
      return pmt(rate, nper, pv, fv, type) - ipmt(rate, per, nper, pv, fv, type);
    },
    CUMIPMT: (a) => {
      if (a.length < 6) return NA();
      const { rate, nper, pv, start, end, type } = cumArgs(a);
      let sum = 0;
      for (let per = start; per <= end; per += 1) sum += ipmt(rate, per, nper, pv, 0, type);
      return sum;
    },
    CUMPRINC: (a) => {
      if (a.length < 6) return NA();
      const { rate, nper, pv, start, end, type } = cumArgs(a);
      const p = pmt(rate, nper, pv, 0, type);
      let sum = 0;
      for (let per = start; per <= end; per += 1) sum += p - ipmt(rate, per, nper, pv, 0, type);
      return sum;
    },
    SLN: (a) => { const cost = num(a[0]), salvage = num(a[1]), life = num(a[2]); return life === 0 ? DIV0() : (cost - salvage) / life; },
    EFFECT: (a) => { const nominal = num(a[0]), n = int(a[1]); return nominal <= 0 || n < 1 ? NUM() : (1 + nominal / n) ** n - 1; },
    NOMINAL: (a) => { const effect = num(a[0]), n = int(a[1]); return effect <= 0 || n < 1 ? NUM() : ((1 + effect) ** (1 / n) - 1) * n; },

    // SUBTOTAL(9, range): the total of what the filter shows. 1-11 leave out
    // the rows a filter hides; 101-111 also leave out rows hidden by hand or in
    // a collapsed group. Another SUBTOTAL inside the range is never counted
    // twice (Excel).
    SUBTOTAL: (a, env, eng) => {
      const code = int(a[0]);
      const name = SUBTOTAL_FN[code > 100 ? code - 100 : code];
      if (!name || a.length < 2) return err('#VALUE!');
      const kept = [];
      for (const x of a.slice(1)) {
        if (!(x instanceof Rng) || !x.tab) { kept.push(...(x instanceof Rng ? x.flat() : [x])); continue; }
        const out = hooks.filteredOut ? hooks.filteredOut(eng.ctx, eng, x.tab, x.r1, x.r2) : new Set();
        const byHand = code > 100 && hooks.hiddenByHand ? hooks.hiddenByHand(eng.ctx, x.tab) : null;
        const rows = x.rows;
        for (let i = 0; i < rows.length; i += 1) {
          const r = x.r1 + i;
          if (out.has(r) || byHand?.has(r)) continue;
          for (let j = 0; j < rows[i].length; j += 1) {
            if (isSubtotalCell(eng.rawCell(x.tab, r, x.c1 + j))) continue;
            kept.push(rows[i][j]);
          }
        }
      }
      return FN[name]([new Arr(kept.map((v) => [v]))], env, eng);
    },
  };

  const sigs = {
    NPV: 'NPV(rate, value1, [value2, ...])', IRR: 'IRR(cash_flows, [guess])',
    XNPV: 'XNPV(rate, cash_flows, dates)', XIRR: 'XIRR(cash_flows, dates, [guess])',
    MIRR: 'MIRR(cash_flows, finance_rate, reinvest_rate)',
    IPMT: 'IPMT(rate, period, periods, present_value, [future_value], [type])',
    PPMT: 'PPMT(rate, period, periods, present_value, [future_value], [type])',
    CUMIPMT: 'CUMIPMT(rate, periods, present_value, first_period, last_period, type)',
    CUMPRINC: 'CUMPRINC(rate, periods, present_value, first_period, last_period, type)',
    SLN: 'SLN(cost, salvage, life)', EFFECT: 'EFFECT(nominal_rate, periods_per_year)', NOMINAL: 'NOMINAL(effective_rate, periods_per_year)',
    SUBTOTAL: 'SUBTOTAL(function_number, range1, [range2, ...]) - 9 sums what the filter shows',
  };
  return { fns, sigs };
}
