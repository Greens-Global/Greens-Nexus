// The read: a deal in a few plain sentences, written by rules from the model's
// own results (no AI). Summary opens on it and the package leads with it, so
// the screen and the paper tell the same story.
//
// A sentence is a list of parts: a string, or { b: 'figure' } for a number the
// eye should land on. `readText` flattens it for the PDF.
import { count, fmtBy, money, monthWords, mult, pct } from './lib';

const NOUNS = { acquisition: 'An acquisition', development: 'A ground-up development', expansion: 'An expansion', conversion: 'A conversion', refinance: 'A hold review' };
const b = (text) => ({ b: text });
const big = (v) => money(v, { compact: Math.abs(v) >= 1e6 });
const an = (text) => (/^(8|11(?!\d)|18(?!\d))/.test(text) ? 'an' : 'a');     // "an 8.5% cap", "an 11.1% yield"
const list = (names) => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** How far a rule clears (or misses) its bar, as a share of the bar - smallest first is the tightest. */
function margin(c) {
  if (c.value === null || !c.target) return null;
  return c.op === '>=' ? (c.value - c.target) / Math.abs(c.target) : (c.target - c.value) / Math.abs(c.target);
}

export function dealRead({ deal, model, result }) {
  if (!result || result.failed) return [];
  const k = result.metrics; const v = result.verdict;
  const out = [];
  const kind = NOUNS[deal?.kind] || 'This deal';
  const place = [deal?.city, deal?.state].filter(Boolean).join(', ');

  // What it is and what it costs to buy.
  const existing = result.sizes?.existingSf ?? null;
  const size = k.nrsf > 0 ? `${count(k.nrsf)} sq ft${k.units ? ` in ${count(k.units)} units` : ''} once built out` : '';
  const s1 = [`${kind}${place ? ` in ${place}` : ''}`];
  if (k.price > 0) {
    s1.push(' at ', b(money(k.price)));
    if (k.price_per_sf && existing !== 0) s1.push(` (${money(k.price_per_sf, { cents: true })} a sq ft)`);
    if (k.noi_y1 > 0 && k.cap_in !== null) s1.push(`, ${an(pct(k.cap_in))} `, b(`${pct(k.cap_in)} cap`), ` on our Year 1 NOI of ${money(k.noi_y1)}`);
  } else if (size) s1.push(`: ${size}`);
  s1.push('.');
  out.push(s1);
  if (!model.components.some((c) => c.units.length || c.leases.length)) out.push(['Nothing earns rent yet: add the unit mix or the leases on Income.']);

  // What gets built.
  const built = result.phases.filter((p) => p.resolved);
  const never = result.phases.filter((p) => !p.resolved);
  if (built.length === 1) {
    const p = built[0];
    out.push([`${p.name} `, p.newSf > 0 ? `adds ${count(p.newSf)} sq ft for ` : 'costs ', b(big(p.total)), `, built ${monthWords(model, p.start)} to ${monthWords(model, p.end)}.`]);
  } else if (built.length > 1) {
    const sf = built.reduce((s, p) => s + (p.newSf || 0), 0);
    const total = built.reduce((s, p) => s + p.total, 0);
    const last = built.reduce((a, p) => (p.end > a.end ? p : a), built[0]);
    out.push([`${built.length} phases (${list(built.map((p) => p.name))}) `, sf > 0 ? `add ${count(sf)} sq ft for ` : 'cost ', b(big(total)), `; the last is finished in ${monthWords(model, last.end)}.`]);
  }
  if (never.length) out.push([`${list(never.map((p) => p.name))} never ${never.length === 1 ? 'starts' : 'start'} during the hold, so ${never.length === 1 ? 'it adds' : 'they add'} nothing here.`]);

  // The money.
  if (k.total_cost > 0) {
    const s = ['All in it costs ', b(big(k.total_cost))];
    if (k.equity > k.total_cost * 1.01) s.push(', and equity puts in ', b(big(k.equity)), ' counting the months it covers a shortfall');
    else {
      s.push(': ', b(big(k.equity)), ' of equity');
      if (k.debt > 0) s.push(` and the rest borrowed (${pct(k.ltc, 0)} of cost)`);
    }
    s.push('.');
    out.push(s);
  }

  // Where it gets to.
  if (k.stabilized_noi > 0) {
    const s = result.stabilizes ? [`It stabilizes in ${monthWords(model, result.stabMonth)} at `] : ['It does not stabilize during the hold; the best year earns '];
    s.push(b(money(k.stabilized_noi)), ' of NOI');
    if (k.yoc !== null) s.push(`, ${an(pct(k.yoc))} `, b(`${pct(k.yoc)} yield on cost`));
    if (k.dev_spread !== null && built.length) s.push(` (${(k.dev_spread * 100).toFixed(1)} pts ${k.dev_spread >= 0 ? 'over' : 'under'} the exit cap)`);
    s.push('.');
    out.push(s);
  }

  // The way out.
  if (k.exit_value > 0 && k.levered_irr !== null) {
    const hold = model.general.holdYears;
    out.push([`Sold at the end of year ${hold} at ${an(String(model.exit.capRatePct))} ${model.exit.capRatePct}% cap for `, b(big(k.exit_value)), `, equity earns ${an(pct(k.levered_irr))} `, b(`${pct(k.levered_irr)} IRR`), ' and ', b(mult(k.equity_multiple)), ` its money, ${k.profit >= 0 ? 'a profit of' : 'a loss of'} ${big(Math.abs(k.profit))}.`]);
  }

  // What to watch: a rule that misses, else the one with the least room.
  const judged = v.checks.filter((c) => c.must && c.value !== null).map((c) => ({ c, m: margin(c) })).filter((x) => x.m !== null).sort((a, z) => a.m - z.m);
  if (v.failing?.length) {
    out.push([`It misses ${list(v.failing.map((c) => (c.value === null ? `${c.label} (no figure yet)` : `${c.label} (${fmtBy(c.fmt, c.value, { asRule: true })} against ${fmtBy(c.fmt, c.target, { asRule: true })})`)))}.`]);
  } else if (judged.length) {
    const { c } = judged[0];
    out.push([`The rule with the least room is ${c.label}: `, b(fmtBy(c.fmt, c.value, { asRule: true })), ` against ${fmtBy(c.fmt, c.target, { asRule: true })}.`]);
  }
  const broker = model.inPlace.brokerNoi;
  if (broker && k.noi_y1 > 0 && Math.abs(broker / k.noi_y1 - 1) >= 0.03) {
    out.push([`The broker's NOI of ${money(broker)} is `, b(`${pct(Math.abs(broker / k.noi_y1 - 1), 0)} ${broker > k.noi_y1 ? 'above' : 'below'} ours`), '.']);
  }
  return out;
}

export const readText = (sentences) => sentences.map((s) => s.map((p) => (typeof p === 'string' ? p : p.b)).join('')).join(' ');
