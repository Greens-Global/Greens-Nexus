// Employee Compensation, one person and the bonus round (Neil, 12/17/2026:
// "see an individual employee in a very clear manner ... analyze and calculate
// how much of a bonus we want to give and what they've earned to date as well
// as what may have been spent on their behalf"). The pure side: nothing here
// reads the ledger or works a posted figure out a second time - the server's
// sums (paid / onTop / support / allIn, routers/accounting_compensation.py
// with_totals) are read as they come. What IS worked out here is only what a
// person types into a worksheet: a bonus they are thinking about.
import { formatDate } from '../../lib/datetime';
import { isContractor } from './compensationModel';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (n) => Number(n) || 0;

/** The first name, for the page's sentences ("Jordan has cost ..."). */
export const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'This person';

/**
 * The pay entry in force on `day` (YYYY-MM-DD) from People's history (newest
 * first; '' = since always), or null when the history does not reach that day.
 */
export function rateAt(pay, day) {
  const hit = (pay?.history || []).find((e) => !e.effectiveDate || e.effectiveDate <= day);
  return hit && num(hit.rate) > 0 ? hit : null;
}
/** A year of that pay: the hourly rate x the year's hours, or the monthly salary x 12. */
export const annualOf = (entry, annualHours = 2080) => (entry ? r2(num(entry.rate) * (entry.payType === 'salary' ? 12 : annualHours)) : 0);

/**
 * The person's years from GET /accounting/compensation/person, oldest first:
 * [{ year, label, from, to, now, values, accounts, workersComp, rate, base }].
 * The first year says the day they started in it, the running year "so far".
 */
export function yearRows(person, pay, { annualHours = 2080 } = {}) {
  const today = person?.today || '';
  const thisYear = today.slice(0, 4);
  const start = pay?.startDate || '';
  return (person?.years || []).map((y, i) => {
    const year = String(y.key).slice(0, 4);
    const now = year === thisYear;
    const to = now ? today : `${year}-12-31`;
    const rate = rateAt(pay, to);
    const startedIn = i === 0 && start && start.slice(0, 4) === year && start.slice(5) !== '01-01';
    return {
      year, now, from: `${year}-01-01`, to, values: y.values || {}, accounts: y.accounts || {}, workersComp: y.workersComp || [],
      label: now ? `${year} So Far` : startedIn ? `${year}, From ${formatDate(start).slice(0, 5)}` : year,
      rate, base: annualOf(rate, annualHours),
    };
  });
}
/** Every year added up: { paid, bonus, onTop, support, allIn }. */
export function lifeTotals(rows) {
  const out = { paid: 0, bonus: 0, onTop: 0, support: 0, allIn: 0 };
  (rows || []).forEach((r) => Object.keys(out).forEach((k) => { out[k] = r2(out[k] + num(r.values?.[k])); }));
  return out;
}

/** The months of the period, each with its three parts and its share of the tallest: [{ key, label, values, accounts, h }]. */
export function monthBars(person) {
  const months = (person?.months || []).map((m) => {
    const v = m.values || {};
    return { key: String(m.key).slice(0, 7), values: v, accounts: m.accounts || {}, parts: [Math.max(0, num(v.paid)), Math.max(0, num(v.onTop)), Math.max(0, num(v.support))] };
  });
  const peak = Math.max(0, ...months.map((m) => m.parts[0] + m.parts[1] + m.parts[2]));
  return months.map((m) => ({ ...m, share: m.parts.map((p) => (peak > 0 ? p / peak : 0)) }));
}

/** The payroll taxes the company adds to a dollar of pay, from the person's own period: employer payroll taxes / gross pay. */
export function taxRate(v) {
  const gross = num(v?.totalPayroll);
  return gross > 0 ? num(v?.totalTaxes) / gross : 0;
}

export const BONUS_MODES = [
  { key: 'amount', label: 'Amount' },
  { key: 'pct', label: '% of Base' },
  { key: 'weeks', label: 'Weeks of Pay' },
];

/**
 * A bonus being thought about - a scratchpad, never saved: what `value` typed
 * as an amount, a percent of base or weeks of pay comes to, and what it costs
 * the company with the payroll taxes on top. Everything is in the currency
 * the person is PAID in; a figure from the ledger (dollars) is set beside it
 * only when the person is paid in dollars - rupees are never added to dollars.
 *   amount, pctOfBase, weeks, taxes, taxRate, cost
 *   periodBonuses  the period's bonuses with this one   (dollars only)
 *   vsLastYear     that, against all of last year's      (dollars only)
 *   allIn          the period's All In with its cost     (dollars only)
 */
export function bonusWorkout({ mode = 'amount', value = 0, pay = null, cur = null, lastYearBonus = null } = {}) {
  const base = num(pay?.annualBase);
  const typed = Math.max(0, num(value));
  const amount = r2(mode === 'pct' ? base * typed / 100 : mode === 'weeks' ? base / 52 * typed : typed);
  const usd = !pay?.currency || pay.currency === 'USD';
  // A contractor's fee carries no payroll tax; neither does pay in another currency (no US payroll behind it).
  const rate = usd && !isContractor({ pay }) ? taxRate(cur) : 0;
  const taxes = r2(amount * rate);
  const out = {
    amount, currency: pay?.currency || 'USD', usd, base,
    pctOfBase: base > 0 ? r2(amount / base * 100) : null, weeks: base > 0 ? r2(amount / (base / 52)) : null,
    taxRate: rate, taxes, cost: r2(amount + taxes), periodBonuses: null, vsLastYear: null, allIn: null,
  };
  if (usd && cur) {
    out.periodBonuses = r2(num(cur.bonus) + amount);
    out.vsLastYear = lastYearBonus == null ? null : r2(out.periodBonuses - num(lastYearBonus));
    out.allIn = r2(num(cur.allIn) + out.cost);
  }
  return out;
}

/**
 * How the person's bonuses sit among the people they work with: the others in
 * their department on the list with a bonus in the period. { department,
 * people, given, low, high, middle } - null with no department or nobody else.
 */
export function bonusPeers(rows, person) {
  const dept = person?.department || '';
  if (!dept) return null;
  const mates = (rows || []).filter((r) => (r.department || '') === dept && (r.company || '') === (person.company || '') && !r.offLedger && !r.priorOnly && r.active !== false);
  if (mates.length < 2) return null;
  const given = mates.map((r) => num(r.cur?.bonus)).filter((b) => b > 0).sort((a, b) => a - b);
  const mid = given.length ? (given.length % 2 ? given[(given.length - 1) / 2] : r2((given[given.length / 2 - 1] + given[given.length / 2]) / 2)) : 0;
  return { department: dept, people: mates.length, given: given.length, low: given[0] || 0, high: given[given.length - 1] || 0, middle: mid };
}

/** Nexus's own bonus records (a reason and who added it), by the year they pay in. */
export function bonusesByYear(list) {
  const by = new Map();
  (list || []).forEach((b) => {
    const y = String(b.date || '').slice(0, 4);
    if (!by.has(y)) by.set(y, []);
    by.get(y).push(b);
  });
  return by;
}

/** The accounts of one part of a line, the largest first: [{ account, title, amount, prior }]. */
export function partAccounts(subject, line, part) {
  const seen = new Map();
  ['cur', 'prior'].forEach((p) => (subject?.accounts?.[p]?.[line] || []).forEach((a) => {
    if ((a.part || '') !== part) return;
    const row = seen.get(a.account) || { account: a.account, title: a.title || '', amount: 0, prior: 0 };
    row[p === 'cur' ? 'amount' : 'prior'] = r2(row[p === 'cur' ? 'amount' : 'prior'] + num(a.amount));
    seen.set(a.account, row);
  }));
  return [...seen.values()].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.account.localeCompare(b.account));
}

/** The vendors an account's amount was paid through, in words: "Acme Staffing and Beta LLC" ('' with none, or only the person themselves - `own` is their name). */
export function vendorsFor(person, account, part, own = '') {
  const self = String(own || '').trim().toLowerCase();
  const names = (person?.vendors || []).filter((v) => v.part === part && (v.accounts || []).some((a) => a.account === account)).map((v) => v.name)
    .filter((n) => n && String(n).trim().toLowerCase() !== self);
  const uniq = [...new Set(names)];
  if (!uniq.length) return '';
  return uniq.length <= 2 ? uniq.join(' and ') : `${uniq.slice(0, 2).join(', ')} and ${uniq.length - 2} more`;
}

// ── The bonus round: what is typed stays in this browser, for this person ───
const DRAFT_KEY = (email) => `nx-comp-bonus-draft:${String(email || 'me').toLowerCase()}`;
/** { rowKey: amount } typed into the Bonuses view. Never sent anywhere. */
export function readBonusDraft(email) {
  try {
    const raw = JSON.parse(window.localStorage.getItem(DRAFT_KEY(email)) || '{}');
    return raw && typeof raw === 'object' ? Object.fromEntries(Object.entries(raw).filter(([, v]) => num(v) > 0).map(([k, v]) => [k, num(v)])) : {};
  } catch { return {}; }
}
export function writeBonusDraft(email, draft) {
  try {
    const kept = Object.fromEntries(Object.entries(draft || {}).filter(([, v]) => num(v) > 0));
    if (Object.keys(kept).length) window.localStorage.setItem(DRAFT_KEY(email), JSON.stringify(kept));
    else window.localStorage.removeItem(DRAFT_KEY(email));
  } catch { /* a browser that keeps nothing still works for the visit */ }
}

/**
 * The round, row by row: each person with what is typed for them and what it
 * would cost. `lastYear` = employee code -> bonuses in all of last year.
 * Totals are for the people paid in dollars; other currencies are counted
 * apart, never added in: { rows, usd: { given, lastYear, add, cost, people },
 * other: [{ currency, add, people }] }.
 */
export function bonusRound(rows, draft, lastYear, keyOf) {
  const out = [];
  const usd = { given: 0, givenPeople: 0, lastYear: 0, add: 0, cost: 0, people: 0 };
  const other = new Map();
  (rows || []).forEach((r) => {
    const add = num(draft?.[keyOf(r)]);
    const w = bonusWorkout({ value: add, pay: r.pay, cur: r.cur, lastYearBonus: lastYear ? num(lastYear[String(r.code || '').toUpperCase()]) : null });
    const last = lastYear ? num(lastYear[String(r.code || '').toUpperCase()]) : null;
    out.push({ ...r, add, round: w, bonusLastYear: last });
    usd.given = r2(usd.given + num(r.cur?.bonus));
    if (num(r.cur?.bonus) > 0) usd.givenPeople += 1;
    usd.lastYear = r2(usd.lastYear + num(last));
    if (!add) return;
    if (w.usd) { usd.add = r2(usd.add + add); usd.cost = r2(usd.cost + w.cost); usd.people += 1; } else {
      const g = other.get(w.currency) || { currency: w.currency, add: 0, people: 0 };
      g.add = r2(g.add + add); g.people += 1;
      other.set(w.currency, g);
    }
  });
  return { rows: out, usd, other: [...other.values()] };
}
