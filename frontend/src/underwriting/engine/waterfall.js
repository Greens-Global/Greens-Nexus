// The equity waterfall: who gets what of the cash a deal throws off.
//
// Money in is split by ownership (the investors' share and ours). Money out
// runs down the tiers in order. Each tier with a hurdle pays out at its own
// split until the investors have earned that hurdle as an IRR on everything
// they put in (the first tier is usually "capital back plus the preferred
// return", with no promote); the last tier has no hurdle and takes the rest.
// A tier's promote comes off the top for the sponsor; what is left is shared
// by ownership.
//
// Each hurdle keeps a balance of what the investors are still owed at that
// rate: it grows monthly, a contribution adds to it, a distribution to the
// investors pays it down. That is the standard way to hit an IRR hurdle
// exactly, month by month.
import { irrAnnual, monthlyOf } from './finance.js';

const pc = (v) => (Number(v) || 0) / 100;

export function runWaterfall(lev, equity) {
  const lpPct = pc(equity.lpPct);
  const gpPct = 1 - lpPct;
  const tiers = [...(equity.tiers || [])]
    .sort((a, b) => (a.hurdlePct === null ? 1 : b.hurdlePct === null ? -1 : a.hurdlePct - b.hurdlePct))
    .map((t) => ({ hurdlePct: t.hurdlePct, promote: pc(t.promotePct), rate: t.hurdlePct === null ? null : monthlyOf(pc(t.hurdlePct)), owed: 0, paid: 0 }));
  if (!tiers.length) tiers.push({ hurdlePct: null, promote: 0, rate: null, owed: 0, paid: 0 });

  const n = lev.length;
  const lp = new Array(n).fill(0);
  const gp = new Array(n).fill(0);
  let promoteTotal = 0;
  let lpIn = 0; let gpIn = 0; let lpOut = 0; let gpOut = 0;

  for (let t = 0; t < n; t += 1) {
    if (t > 0) for (const tier of tiers) if (tier.rate !== null) tier.owed *= 1 + tier.rate;
    const cf = lev[t] || 0;
    if (cf < 0) {
      const c = -cf;
      lp[t] = -c * lpPct; gp[t] = -c * gpPct;
      lpIn += c * lpPct; gpIn += c * gpPct;
      for (const tier of tiers) if (tier.rate !== null) tier.owed += c * lpPct;
    } else if (cf > 0) {
      let left = cf;
      for (let k = 0; k < tiers.length && left > 1e-9; k += 1) {
        const tier = tiers[k];
        const lpShare = lpPct * (1 - tier.promote);
        const last = k === tiers.length - 1;
        let take = left;
        if (tier.rate !== null && lpShare > 0 && !last) take = Math.min(left, Math.max(0, tier.owed) / lpShare);
        else if (tier.rate !== null && lpShare > 0 && last) take = left;
        if (take <= 0) continue;
        const toLp = take * lpShare;
        const prom = take * tier.promote;
        lp[t] += toLp; gp[t] += take - toLp;
        lpOut += toLp; gpOut += take - toLp; promoteTotal += prom;
        tier.paid += take;
        for (const other of tiers) if (other.rate !== null) other.owed -= toLp;
        left -= take;
      }
    }
  }

  return {
    lp, gp,
    lpIrr: irrAnnual(lp), gpIrr: irrAnnual(gp),
    lpIn, gpIn, lpOut, gpOut,
    lpMultiple: lpIn > 0 ? lpOut / lpIn : null,
    gpMultiple: gpIn > 0 ? gpOut / gpIn : null,
    promote: promoteTotal,
    tiers: tiers.map((t) => ({ hurdlePct: t.hurdlePct, promotePct: t.promote * 100, paid: t.paid })),
  };
}
