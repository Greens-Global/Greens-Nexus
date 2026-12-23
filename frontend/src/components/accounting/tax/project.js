// Accounting > Tax Returns: a tax year still running (Neil, 12/22/2026: "The
// point of the tax reports is to create tax projections"). The closed months
// are the ledger's; each month left is the larger of what is already posted
// for it and the same month last year, account by account - depreciation or a
// property tax already posted for December is actual, never guessed twice.
// An account the books stopped using is not expected again, and one that is new
// this year goes on at its own average (2026: Texas insurance moved from one
// account to another, and last December's bill would have counted twice). A
// person may type a line's rest of the year over the estimate. Pure functions.
import { FORMS, buildReturn, linesOf, round2 } from './engine';

const pad = (n) => String(n).padStart(2, '0');
/** The twelve months of a tax year: ['2026-01', ...]. A company's own year ends on its MM-DD (`yearEnd`). */
export function monthsOf(year, yearEnd = '') {
  const end = Number(String(yearEnd || '12-31').slice(0, 2)) || 12;
  return Array.from({ length: 12 }, (_, i) => { const m = end + i; const y = Number(year) + Math.floor(m / 12) - (end === 12 ? 1 : 0); return `${y}-${pad((m % 12) + 1)}`; });
}
const lastDay = (ym) => new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
/** A tax year's first and last day. Tax year 2025 ending 06/30 is 07/01/2025 to 06/30/2026. */
export function yearRange(year, yearEnd = '') {
  const m = monthsOf(year, yearEnd);
  return { from: `${m[0]}-01`, to: `${m[11]}-${pad(lastDay(m[11]))}` };
}
/** How many of the year's months are closed on `today`: a month counts once it is over. */
export const closedMonths = (months, today) => months.filter((m) => `${m}-31` < today && m !== today.slice(0, 7)).length;
const back = (ym) => `${Number(ym.slice(0, 4)) - 1}${ym.slice(4)}`;
// Booked once a year: left out of the month by month picture, never out of the return.
const YEARLY = new Set(['69101', '69102']);
const INCOME = new Set(['revenue', 'other_income']);
export const PL = ['revenue', 'cogs', 'expense', 'other_income', 'other_expense'];

const asSections = (map) => PL.map((key) => ({ key, accounts: [...map.values()].filter((a) => a.section === key).map((a) => ({ account_no: a.code, title: a.title, amount: round2(a.amount) })).filter((a) => a.amount) }));

/**
 * rows = GET /accounting/reports/buckets?by=month over this year and the last
 * ([{ account_no, title, section, bucket, debit, credit }]).
 * -> { actual, rest, all, last: buildReturn results (`last` = the year before), months: [{ month, actual, net, last }], closed }
 * `typed` = { [lineId]: what the whole year comes to on a line, from the rest of
 * the year a person typed }: kept as the YEAR so that a month closing never
 * counts the same money twice. Once more than that is posted, nothing is left.
 */
export function projectReturn(profile, rows, { months, closed, maps = {}, typed = {} }) {
  const posted = new Map(); const info = new Map();
  (rows || []).forEach((r) => {
    if (!PL.includes(r.section)) return;
    const code = String(r.account_no);
    const v = (Number(r.debit) || 0) - (Number(r.credit) || 0);
    const key = `${code}|${String(r.bucket || '').slice(0, 7)}`;
    posted.set(key, (posted.get(key) || 0) + (INCOME.has(r.section) ? -v : v));
    if (!info.has(code)) info.set(code, { code, title: r.title || '', section: r.section });
  });
  const at = (code, m) => posted.get(`${code}|${m}`) || 0;
  const actual = new Map(); const rest = new Map(); const all = new Map(); const last = new Map(); const booked = new Set();
  const series = months.map((m, i) => ({ month: m, actual: i < closed, net: 0, last: 0 }));
  info.forEach((a, code) => {
    let done = 0; let left = 0;
    const sign = INCOME.has(a.section) ? 1 : -1;
    const past = months.slice(0, closed);
    const nowIn = past.filter((m) => at(code, m)).length; const wasIn = past.filter((m) => at(code, back(m))).length;
    const stopped = nowIn === 0 && wasIn >= 3;
    const fresh = nowIn >= 3 && !months.some((m) => at(code, back(m)));
    const average = fresh ? past.reduce((t, m) => t + at(code, m), 0) / closed : 0;
    months.forEach((m, i) => {
      const now = at(code, m); const was = at(code, back(m));
      const guess = stopped ? 0 : fresh ? average : was;
      const use = i < closed ? now : (Math.abs(now) >= Math.abs(guess) || (fresh && now) ? now : guess);
      if (i < closed) done += use; else { left += use; if (now && use === now) booked.add(code); }
      if (!YEARLY.has(code)) { series[i].net += sign * use; series[i].last += sign * was; }
    });
    actual.set(code, { ...a, amount: done }); rest.set(code, { ...a, amount: left }); all.set(code, { ...a, amount: done + left });
    last.set(code, { ...a, amount: months.reduce((t, m) => t + at(code, back(m)), 0) });
  });
  const build = (map) => buildReturn(profile, asSections(map), { maps });
  const out = { actual: build(actual), rest: build(rest), all: build(all), last: build(last), months: series.map((s) => ({ ...s, net: round2(s.net), last: round2(s.last) })), closed, booked: [...booked] };
  // A typed estimate replaces a line's rest of the year; the totals follow it.
  const defs = linesOf(FORMS[profile.form]);
  const ids = Object.keys(typed || {}).filter((id) => defs.get(id)?.sign && Number.isFinite(Number(typed[id])));
  if (ids.length) {
    const left = Object.fromEntries(ids.map((id) => { const n = round2(Number(typed[id]) - out.actual.value(id)); return [id, Number(typed[id]) && Math.sign(n) !== Math.sign(Number(typed[id])) ? 0 : n]; }));
    withTyped(out.rest, left, ids, () => 0); withTyped(out.all, left, ids, (id) => out.actual.value(id));
  }
  return out;
}
function withTyped(ret, typed, ids, base) {
  const defs = linesOf(ret.form); const plain = ret.value;
  const add = Object.fromEntries(ids.map((id) => [id, round2(base(id) + Number(typed[id]) - plain(id))]));
  const seen = new Map();
  const shift = (id) => {
    if (seen.has(id)) return seen.get(id);
    seen.set(id, 0);
    const def = defs.get(id);
    const v = def?.calc ? def.calc.reduce((s, tok) => s + (tok.startsWith('@') || tok.startsWith('-@') ? 0 : tok.startsWith('-') ? -shift(tok.slice(1)) : shift(tok)), 0) : add[id] || 0;
    seen.set(id, v);
    return v;
  };
  ret.value = (id) => round2(plain(id) + shift(id));
}
