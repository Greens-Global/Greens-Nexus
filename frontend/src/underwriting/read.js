// The read: a deal in a few plain sentences, written by rules from the model's
// own results (no AI). Summary opens on it and the package leads with it, so
// the screen and the paper tell the same story.
//
// A sentence is a list of parts: a string, or { b: 'figure' } for a number the
// eye should land on. `readText` flattens it for the PDF.
import { count, day, fmtBy, money, monthWords, mult, pct } from './lib';
import { fixed } from '../lib/numberText';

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
    if (k.dev_spread !== null && built.length) s.push(` (${fixed(Math.abs(k.dev_spread * 100), 1)} pts ${k.dev_spread >= 0 ? 'over' : 'under'} the exit cap)`);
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
  // The market, in one sentence, when a study is on file.
  const mk = marketRead(result.market, { brief: true });
  if (mk.length) out.push(mk[0]);
  // And what comparable properties sold for, in one more.
  const sold = salesRead(result.market, { brief: true });
  if (sold.length) out.push(sold[0]);
  return out;
}

const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];
const howMany = (n) => (n <= 12 ? NUMBER_WORDS[n] : count(n));
const aboveBelow = (gap) => (Math.abs(gap) < 0.005 ? 'level with' : `${pct(Math.abs(gap), 0)} ${gap > 0 ? 'above' : 'below'}`);

/**
 * The market study in sentences (engine/market.js `marketFigures`). `brief`
 * is the one sentence the deal's own read carries.
 */
export function marketRead(f, { brief = false } = {}) {
  if (!f) return [];
  const out = [];
  const n = f.open.length;
  const comps = `${howMany(n).toLowerCase()} ${n === 1 ? 'competitor' : 'competitors'}`;
  if (brief) {
    if (f.rentGap !== null) out.push(['Against the market, street rates here are ', b(aboveBelow(f.rentGap)), ` the average of the ${comps} surveyed${f.supply.perPersonAll !== null ? `, in an area with ${f.supply.perPersonAll.toFixed(1)} sq ft of storage a person once everything planned is open` : ''}.`]);
    else if (n) out.push([`${howMany(n)} ${n === 1 ? 'competitor is' : 'competitors are'} on file, with no rates yet to compare ours with.`]);
    return out;
  }
  const radius = f.market.area.radiusMiles;
  if (n) {
    const first = [b(`${howMany(n)} ${n === 1 ? 'competitor' : 'competitors'}`), ` ${n === 1 ? 'is' : 'are'} on file${radius ? ` within ${count(radius, 1)} ${radius === 1 ? 'mile' : 'miles'}` : ''}`];
    if (f.supply.openSf > 0) first.push(', ', b(`${count(f.supply.openSf)} sq ft`), ` between ${n === 1 ? 'it' : 'them'}`);
    if (f.occ !== null) first.push(' and ', b(`${pct(f.occ, 0)} occupied`), ' on average');
    first.push('.');
    out.push(first);
  } else out.push(['No open competitors are on file yet.']);
  if (f.rentGap !== null) {
    const widest = f.lines.filter((l) => l.gap !== null).sort((a, z) => Math.abs(z.gap) - Math.abs(a.gap))[0];
    out.push(['On the sizes surveyed, our street rates run ', b(aboveBelow(f.rentGap)), ' their average', widest && f.lines.filter((l) => l.gap !== null).length > 1 && Math.abs(widest.gap) >= 0.03
      ? `; the widest gap is the ${widest.label}, ${money(widest.ours)} against ${money(widest.avg)}.` : '.']);
  } else if (n && f.newest) out.push(['None of the sizes surveyed is matched to a unit type on Income yet, so our rates are not compared.']);
  const s = f.supply;
  if (s.perPersonNow !== null) {
    const line = ['The trade area has ', b(`${s.perPersonNow.toFixed(1)} sq ft`), ' of storage a person today'];
    if (s.perPersonAll !== null && s.all > s.now) line.push(' and ', b(s.perPersonAll.toFixed(1)), ` with ${[s.comingSf > 0 ? `the ${count(s.comingSf)} sq ft coming nearby` : '', s.ourNew > 0 ? `the ${count(s.ourNew)} this deal adds` : ''].filter(Boolean).join(' and ')}`);
    line.push('.');
    out.push(line);
  } else if (f.coming.length) {
    out.push([b(`${howMany(f.coming.length)} ${f.coming.length === 1 ? 'project' : 'projects'}`), ` ${f.coming.length === 1 ? 'is' : 'are'} planned or being built nearby${s.comingSf > 0 ? `, ${count(s.comingSf)} sq ft in all` : ''}.`]);
  }
  if (f.newest) out.push([`The newest survey is from ${day(f.newest)}${f.age > f.market.area.staleDays ? `, ${count(f.age)} days ago` : ''}.`]);
  return out;
}

const overUnder = (gap, one) => (Math.abs(gap) < 0.005 ? `level with ${one ? 'it' : 'them'}` : `${pct(Math.abs(gap), 0)} ${gap > 0 ? 'over' : 'under'}`);
const capWords = (v) => `${Number(v.toFixed(2))}%`;
const monthYear = (iso) => `${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * The study's comparable sales in ONE sentence (`marketFigures().sales`): how many, since when,
 * what they average a sq ft and at what cap rate, and our price beside them. `brief` is the
 * sentence the deal's own read carries, where nothing around it says these are sales.
 */
export function salesRead(f, { brief = false } = {}) {
  const s = f?.sales;
  if (!s) return [];
  const n = s.count; const one = n === 1;
  const psf = s.psf.avg !== null ? `${money(s.psf.avg)} a sq ft` : '';
  const cap = s.cap.avg !== null ? capWords(s.cap.avg) : '';
  const atCap = cap ? `sold at ${an(cap)} ${cap} cap rate${s.cap.n === 1 ? '' : ' on average'}` : '';
  if (brief) {
    if (!psf && !cap) return [];
    const them = `the ${howMany(n).toLowerCase()} comparable ${one ? 'sale' : 'sales'} on file`;
    const out = s.priceGap !== null
      ? [`Against ${them}, the price here is `, b(overUnder(s.priceGap, one)), Math.abs(s.priceGap) < 0.005 ? ` at ${psf}` : ` ${one ? 'its' : 'their average of'} ${psf}`]
      : [`T${them.slice(1)} ${psf ? `${one ? 'sold at' : 'average'} ${psf}` : atCap}`];
    if (cap && psf) out.push(`, and ${one ? 'it' : 'they'} ${atCap}`);
    if (cap && s.ourCap !== null) out.push(` against our ${capWords(s.ourCap)} exit`);
    out.push('.');
    return [out];
  }
  const out = [b(`${howMany(n)} ${one ? 'sale' : 'sales'}`)];
  if (s.oldest) out.push(` ${one ? 'from' : 'since'} ${monthYear(s.oldest)}`);
  if (!psf && !cap) out.push(` ${one ? 'is' : 'are'} on file, with no price and size yet to work out a price a sq ft`);
  else {
    out.push(one ? ' sold at ' : ' average ');
    if (psf) out.push(b(psf));
    if (psf && cap) out.push(' and ');
    if (cap) out.push(`${an(cap)} `, b(`${cap} cap rate`));
    if (cap && !one && s.cap.n < n) out.push(` on the ${howMany(s.cap.n).toLowerCase()} that ${s.cap.n === 1 ? 'gives' : 'give'} one`);
  }
  if (s.priceGap !== null) out.push('; our price is ', b(`${money(s.ours)} a sq ft`), ', ', b(overUnder(s.priceGap, one)));
  out.push('.');
  return [out];
}

export const readText = (sentences) => sentences.map((s) => s.map((p) => (typeof p === 'string' ? p : p.b)).join('')).join(' ');
