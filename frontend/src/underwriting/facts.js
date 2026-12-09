// The deal as the facts an AI memo is drafted from (ai.jsx MemoSheet,
// POST /underwriting/ai/memo): what the engine already worked out, in plain
// lines. The model never does the math - it is handed the answers.
import { dealRead, marketRead, readText } from './read';
import { fmtBy, money, mult, pct } from './lib';

/** The deal as the facts a memo is drafted from: what the engine worked out, in plain lines. */
export function dealFacts({ deal, model, result }) {
  const k = result.metrics; const v = result.verdict;
  const lines = [
    `Deal: ${deal.name}. Kind: ${deal.kind}. Place: ${[deal.city, deal.state].filter(Boolean).join(', ') || 'not set'}. Stage: ${deal.status}.`,
    readText(dealRead({ deal, model, result })),
    `Purchase price ${money(model.purchase.price)}. Total cost ${money(k.total_cost)}. Equity needed ${money(k.equity)}. Most borrowed ${money(k.debt)}.`,
    `Year 1 NOI ${money(k.noi_y1)}. Stabilized NOI ${money(k.stabilized_noi)}${result.stabilizes ? `, reached in month ${result.stabMonth}` : ', not reached during the hold'}.`,
    `Going-in cap ${pct(k.cap_in, 2)}. Yield on cost ${pct(k.yoc, 2)}. Exit cap ${model.exit.capRatePct}%. Hold ${model.general.holdYears} years.`,
    `Levered IRR ${pct(k.levered_irr)}. Unlevered IRR ${pct(k.unlevered_irr)}. Equity multiple ${mult(k.equity_multiple)}. Profit ${money(k.profit)}. Lowest DSCR ${k.dscr_min === null ? 'no debt' : mult(k.dscr_min)}. Breakeven occupancy ${pct(k.breakeven_occ, 0)}.`,
    `Verdict by the team's own rules: ${v.verdict}${v.targetPrice ? `, passes at ${money(v.targetPrice)} or below` : ''}. ${v.line}`,
    ...v.checks.map((c) => `Rule: ${c.label} ${c.op} ${fmtBy(c.fmt, c.target, { asRule: true })}${c.must ? ' (must have)' : ''}: ${c.value === null ? 'no figure yet' : `${fmtBy(c.fmt, c.value, { asRule: true })}, ${c.pass ? 'passes' : 'misses'}`}.`),
    ...result.phases.map((p) => `Phase: ${p.name}, ${money(p.total)}, ${p.resolved ? `starts month ${p.start}` : 'never starts in this model'}, adds ${Math.round(p.newSf || 0).toLocaleString('en-US')} sq ft.`),
    model.inPlace.brokerNoi ? `Broker's NOI ${money(model.inPlace.brokerNoi)}.` : '',
    result.market ? `Market: ${readText(marketRead(result.market))}` : 'No market study is on file.',
    ...result.warnings.map((w) => `To check: ${w.text}`),
    model.thesis ? `The team's thesis so far: ${model.thesis}` : '',
    ...model.checklist.filter((q) => q.text).map((q) => `Open question already listed${q.done ? ' (answered)' : ''}: ${q.text}`),
  ];
  return lines.filter(Boolean).join('\n').slice(0, 11500);
}
