// Start the Raise (Neil, 12/10/2026, plan https://claude.ai/artifact/7iqqnPCdnAi6oDWDxL6FNn):
// what an Underwriting deal hands Investor Relations once it is Under
// Contract. Every figure is the engine's own (engine/run.js, waterfall.js) -
// nothing is worked out a second time here, it is only picked and named.
//
// The plan is always made from the SAVED scenario (`keptFrom`), never from
// numbers someone is still typing: the server checks the scenario's rev, so
// the plan, the headline Underwriting saved and the rev all agree.
import { api } from '../api';
import { analyze } from './engine/analyze';
import { normalizeMarket } from './engine/market';
import { normalizeModel } from './engine/defaults';

/** The stages a raise is offered from (the server's RAISE_STATUSES). */
export const RAISE_STATUSES = ['contract', 'closed'];

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** The waterfall as the deal's own terms: the investors' share and the tiers. */
export function waterfallOf(model) {
  const eq = normalizeModel(model).equity;
  return { lpPct: eq.lpPct, tiers: eq.tiers.map((t) => ({ hurdlePct: t.hurdlePct, promotePct: t.promotePct })) };
}

const pctWords = (v) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
// "an 8% return", "an 11% return", "a 15% return".
const aPct = (v) => `${/^(8|1[18](\D|$))/.test(String(Number(v))) ? 'an' : 'a'} ${pctWords(v)}`;

/** One sentence a person reads: "Investors put in 90% and the sponsor 10%. Investors get their
 *  money back with an 8% return first, then the sponsor's promote is 20% until investors reach a
 *  15% return, then 35% from there on." The promote comes off the top; the rest is shared by
 *  ownership (engine/waterfall.js). */
export function waterfallWords(w) {
  if (!w || !Array.isArray(w.tiers) || !w.tiers.length) return '';
  const lp = Number(w.lpPct) || 0;
  const parts = w.tiers.map((t, i) => {
    const promote = Number(t.promotePct) || 0;
    const until = t.hurdlePct === null || t.hurdlePct === undefined ? null : Number(t.hurdlePct);
    if (until !== null && !promote) return `investors get their money back with ${aPct(until)} return first`;
    if (until !== null) return `the sponsor's promote is ${pctWords(promote)} until investors reach ${aPct(until)} return`;
    if (!promote) return 'the rest is shared by ownership';
    return i === 0 ? `the sponsor's promote is ${pctWords(promote)}` : `${pctWords(promote)} from there on`;
  });
  const body = parts.join(', then ');
  return `Investors put in ${pctWords(lp)} and the sponsor ${pctWords(100 - lp)}. ${body.charAt(0).toUpperCase()}${body.slice(1)}.`;
}

/** The first promote above zero: Investor Relations' one "GP promote" figure. */
const firstPromote = (w) => w.tiers.find((t) => Number(t.promotePct) > 0)?.promotePct ?? 0;
/** The first hurdle paid with no promote: the preferred return. */
const prefOf = (w) => w.tiers.find((t) => t.hurdlePct !== null && !Number(t.promotePct))?.hurdlePct ?? null;

/** The years of the hold as Investor Relations keeps them. */
export function planOf(result) {
  const wf = result.waterfall || {};
  const yearOf = (arr, y) => {
    let s = 0;
    for (let t = (y - 1) * 12 + 1; t <= y * 12 && t < (arr?.length || 0); t += 1) if (arr[t] > 0) s += arr[t];
    return s;
  };
  const sponsorIn = (result.su?.sources || []).find((s) => s.key === 'gp')?.amount;
  const investorsIn = (result.su?.sources || []).find((s) => s.key === 'lp')?.amount;
  return {
    lpEquity: round2(investorsIn ?? wf.lpIn),
    sponsorEquity: round2(sponsorIn ?? wf.gpIn),
    lpIrr: finite(result.metrics?.lp_irr),
    lpMultiple: finite(result.metrics?.lp_multiple),
    years: (result.holdYears || []).map((y) => ({
      y: y.y, noi: round2(y.noi), debtService: round2(y.debtService), cashFlow: round2(y.cfOps),
      toInvestors: round2(yearOf(wf.lp, y.y)), toSponsor: round2(yearOf(wf.gp, y.y)),
    })),
  };
}

/** The lines a person ticks on Start the Raise, each with its value already worded by the caller. */
export function raiseLines(deal, model, result) {
  const w = waterfallOf(model);
  const plan = planOf(result);
  const pref = prefOf(w);
  return [
    { key: 'targetRaise', label: 'Raise Target', hint: 'The investors\' share of the equity', value: plan.lpEquity, kind: 'money' },
    pref !== null && { key: 'preferredReturnPct', label: 'Preferred Return', value: pref, kind: 'pts' },
    { key: 'gpPromotePct', label: 'Sponsor Promote', hint: 'The first promote in the waterfall', value: firstPromote(w), kind: 'pts' },
    plan.lpIrr !== null && { key: 'targetIrrPct', label: 'Target Investor IRR', value: round2(plan.lpIrr * 100), kind: 'pts' },
    plan.lpMultiple !== null && { key: 'targetMultiple', label: 'Target Investor Multiple', value: round2(plan.lpMultiple), kind: 'x' },
    { key: 'holdPeriodYears', label: 'Hold', value: normalizeModel(model).general.holdYears, kind: 'years' },
  ].filter(Boolean);
}

/** The saved scenario, run by the engine: { deal, scenario, result }. `scenarioId` empty = the base case. */
export async function keptFrom(dealId, scenarioId = '') {
  const d = await api.uwDeal(dealId);
  const sc = d.scenarios.find((s) => s.id === scenarioId) || d.scenarios.find((s) => s.id === d.deal.baseScenarioId) || d.scenarios[0];
  if (!sc) throw new Error('This deal has no scenario to raise from.');
  const result = analyze(sc.model, { market: normalizeMarket(d.market || {}) });
  return { deal: d.deal, scenario: sc, model: normalizeModel(sc.model), result };
}
