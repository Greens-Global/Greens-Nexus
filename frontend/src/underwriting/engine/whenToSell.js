// When to sell: the whole model run again for every year we could sell in,
// so the hold is a choice that can be seen instead of a number typed once.
// Nothing here is new math - each row is `runModel` with the hold set to that
// year - and nothing changes the model: the plan stays the year on Summary.
import { normalizeModel } from './defaults.js';
import { runModel } from './run.js';
import { evaluateCriteria } from './analyze.js';

const clone = (m) => JSON.parse(JSON.stringify(m));
export const SELL_ROWS_MAX = 15;

/** The years worth showing: from year 1 through a few past the plan (ten at least), the last fifteen of them at most. */
export function sellYearRange(holdYears) {
  const last = Math.min(30, Math.max(10, holdYears + 3));
  const first = Math.max(1, last - SELL_ROWS_MAX + 1);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/**
 * One row a year: what the sale brings and what the equity makes of it.
 *   rows[] = { y, plan, value, net, irr, multiple, profit, lpIrr, passes }   (irr and lpIrr are ratios; passes is null with no must-have rule)
 *   best   = the row with the highest levered IRR (null when no year has one)
 *   shortest = the best year is simply the first one shown (no year is offered as a better plan then)
 */
export function whenToSell(model, opts = {}) {
  const plan = model.general.holdYears;
  const rows = sellYearRange(plan).map((y) => {
    const m = clone(model);
    m.general.holdYears = y;
    const res = runModel(normalizeModel(m), { normalized: true, market: opts.market || null, rates: opts.rates || null, today: opts.today });
    const musts = evaluateCriteria(res).filter((c) => c.must);
    const k = res.metrics;
    return {
      y, plan: y === plan, value: res.exit.value, net: res.exit.net, irr: k.levered_irr ?? null, multiple: k.equity_multiple ?? null,
      profit: k.profit ?? null, lpIrr: res.waterfall?.lpIrr ?? null, passes: musts.length ? musts.every((c) => c.pass) : null,
    };
  });
  const withIrr = rows.filter((r) => r.irr !== null && Number.isFinite(r.irr));
  const best = withIrr.reduce((a, r) => (!a || r.irr > a.irr + 1e-9 ? r : a), null);
  // The best year is the first one shown and the plan is a later one: the return only falls with time.
  const shortest = !!best && best.y === rows[0].y && plan > best.y;
  return { plan, rows, best, shortest };
}

const pctWords = (v) => `${(v * 100).toFixed(1)}%`;
const moneyWords = (v) => {
  const a = Math.abs(v);
  return a >= 1e6 ? `$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M` : `$${Math.round(a / 1000).toLocaleString('en-US')}K`;
};

/** The table in a sentence or two, for the screen and the package. */
export function whenToSellRead(out) {
  if (!out?.best) return [];
  const { best, rows } = out;
  const plan = rows.find((r) => r.plan);
  const lines = [];
  if (!plan || plan.irr === null) {
    lines.push(`The equity earns the most a year if we sell at the end of year ${best.y}: ${pctWords(best.irr)}.`);
  } else if (best.y === plan.y || best.irr - plan.irr < 0.0005) {
    lines.push(`Selling at the end of year ${plan.y}, as planned, is the best year for the equity: ${pctWords(plan.irr)} a year.`);
  } else if (out.shortest) {
    // A deal bought under its value earns the most a year the sooner it is sold, every time. That is the
    // shape of the figure, not a reason to flip the place, so it is said as a trade and no year is offered.
    lines.push(`The yearly return is highest for the shortest hold and falls from there: ${pctWords(best.irr)} selling at the end of year ${best.y}, ${pctWords(plan.irr)} at year ${plan.y}, the plan.`);
    if (plan.profit !== null && best.profit !== null && plan.profit - best.profit >= 1000) {
      lines.push(`Profit runs the other way: ${moneyWords(best.profit)} at year ${best.y} against ${moneyWords(plan.profit)} at year ${plan.y}.`);
    }
  } else {
    const gap = plan.profit !== null && best.profit !== null ? plan.profit - best.profit : null;
    const profit = gap === null || Math.abs(gap) < 1000 ? '' : ` and ${moneyWords(gap)} ${gap > 0 ? 'more' : 'less'} profit`;
    lines.push(`The equity earns the most a year if we sell at the end of year ${best.y} (${pctWords(best.irr)}). The plan, year ${plan.y}, earns ${pctWords(plan.irr)} a year${profit}.`);
  }
  const judged = rows.filter((r) => r.passes !== null);
  if (judged.length && judged.some((r) => r.passes) && judged.some((r) => !r.passes)) {
    const pass = judged.filter((r) => r.passes).map((r) => r.y);
    const run = pass.every((y, i) => i === 0 || y === pass[i - 1] + 1);
    if (run && pass[pass.length - 1] === judged[judged.length - 1].y) lines.push(`The must-have rules pass from year ${pass[0]} on.`);
    else if (run && pass[0] === judged[0].y) lines.push(`The must-have rules pass through year ${pass[pass.length - 1]} and miss after it.`);
    else if (run) lines.push(`The must-have rules pass only from year ${pass[0]} through year ${pass[pass.length - 1]}.`);
    else lines.push(`The must-have rules pass in ${pass.length} of these ${judged.length} years.`);
  } else if (judged.length && judged.every((r) => !r.passes)) {
    lines.push('No year here passes the must-have rules.');
  }
  return lines;
}
