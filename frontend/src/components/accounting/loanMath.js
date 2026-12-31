// Loan arithmetic for Accounting > Loans & Financing (Charmi and Neil, 10/06):
// the amortization schedule ("allow us to build it or upload an existing file
// from the bank") and the rate stress test ("if the interest rate were to go
// up, we should be able to calculate if the income will support the loan").
// Pure functions only - no React, no API - so every figure on both screens is
// covered by loanMath.test.js. Amounts are rounded to cents per period, the
// way a bank's schedule is.

// Half a cent rounds up, away from zero. A figure that is exactly half a cent is
// held a hair under it (8333.335 is 8333.33499...), so it is read to 14 digits
// first: without that 68 of 2,400 audited schedules drifted by a cent or more
// (12/30/2026).
export const round2 = (v) => {
  const n = Number(v) || 0;
  const cents = Math.round(Number((Math.abs(n) * 100).toPrecision(14))) / 100;
  return n < 0 && cents ? -cents : cents;
};
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The loan row as either shape comes in: the Loans review row ({ ratePct,
 *  covenantMin, entityCode, monthlyPi, ... }) or the plain props shape
 *  ({ rate, covenant, entity, ... }). */
export function normalizeLoan(loan = {}) {
  const n = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));
  return {
    id: loan.id ?? '',
    lender: loan.lender || '',
    loanNo: loan.loanNo || '',
    entityCode: loan.entityCode || loan.entity || '',
    entityName: loan.entityName || loan.entity || '',
    balance: n(loan.balance) ?? 0,
    ratePct: n(loan.ratePct ?? loan.rate),
    rateType: (loan.rateType || '').toLowerCase() === 'variable' || (loan.rateType || '').toLowerCase() === 'floating' ? 'floating' : 'fixed',
    maturity: loan.maturity || null,
    monthlyPi: n(loan.monthlyPi),
    noiT12: n(loan.noiT12),
    covenant: n(loan.covenantMin ?? loan.covenant) || 1.35,
  };
}

// ── Dates (ISO strings, no time zones: a payment date is a calendar day) ────
export function parseIso(s) {
  const m = ISO.exec(String(s || ''));
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
  return { y, m: mo, d };
}
export const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** `s` moved by `k` months; the day is kept, or the month's last day when the
 *  month is shorter (Jan 31 + 1 = Feb 28), and a schedule anchored on the
 *  31st keeps coming back to it. */
export function addMonths(s, k) {
  const p = parseIso(s);
  if (!p) return '';
  const idx = p.y * 12 + (p.m - 1) + k;
  const y = Math.floor(idx / 12); const m = (idx % 12) + 1;
  return iso(y, m, Math.min(p.d, daysInMonth(y, m)));
}

export function actualDays(a, b) {
  const pa = parseIso(a); const pb = parseIso(b);
  if (!pa || !pb) return 0;
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

/** US 30/360 (bond basis): every month counts 30 days. The last day of February
 *  starts a period as the 30th, as Excel's YEARFRAC and DAYS360 read it. */
export function days360(a, b) {
  const pa = parseIso(a); const pb = parseIso(b);
  if (!pa || !pb) return 0;
  let d1 = pa.d; let d2 = pb.d;
  const febEnd = (x) => x.m === 2 && x.d === daysInMonth(x.y, 2);
  if (febEnd(pa) && febEnd(pb)) d2 = 30;
  if (d1 === 31 || febEnd(pa)) d1 = 30;
  if (d2 === 31 && d1 === 30) d2 = 30;
  return (pb.y - pa.y) * 360 + (pb.m - pa.m) * 30 + (d2 - d1);
}

// ── Payments ────────────────────────────────────────────────────────────────
/** The level payment that pays `principal` off over `n` periods at the
 *  periodic rate `r`. */
export function pmt(principal, r, n) {
  if (!(n > 0)) return 0;
  if (!r) return principal / n;
  return (principal * r) / (1 - (1 + r) ** -n);
}

/** How many monthly payments are left on a loan, from its balance, rate and
 *  monthly P&I: the payment formula solved for n. null when the payment does
 *  not even cover the interest (it never pays off) or a figure is missing. */
export function impliedRemainingMonths(balance, ratePct, monthlyPayment) {
  const b = Number(balance); const p = Number(monthlyPayment); const r = (Number(ratePct) || 0) / 1200;
  if (!(b > 0) || !(p > 0)) return null;
  if (!r) return Math.ceil(b / p);
  if (p <= b * r) return null;
  // A payment is rounded to cents: one a fraction of a cent short is not a month more.
  return Math.ceil(-Math.log(1 - (b * r) / p) / Math.log(1 + r) - 0.01);
}

/** The European 30/360 (30E/360): a 31st is always read as the 30th. */
export function days30E360(a, b) {
  const pa = parseIso(a); const pb = parseIso(b);
  if (!pa || !pb) return 0;
  return (pb.y - pa.y) * 360 + (pb.m - pa.m) * 30 + (Math.min(pb.d, 30) - Math.min(pa.d, 30));
}
const isLeap = (y) => daysInMonth(y, 2) === 29;
/** Actual/Actual (ISDA): the days in a leap year over 366, the others over 365. */
export function actualActualYears(a, b) {
  const pa = parseIso(a); const pb = parseIso(b);
  if (!pa || !pb) return 0;
  let years = 0;
  for (let y = pa.y; y <= pb.y; y += 1) {
    const from = y === pa.y ? a : iso(y, 1, 1);
    const to = y === pb.y ? b : iso(y + 1, 1, 1);
    years += actualDays(from, to) / (isLeap(y) ? 366 : 365);
  }
  return years;
}

// How interest is counted between two payments (Neil, 12/30/2026: "we need an
// actual/360 option ... make sure all possible methods are added"): the five
// conventions loan documents name, the same five Excel's YEARFRAC knows. "365/360 U.S.
// Rule" on a bank's note IS Actual/360 (the days over 360), so it is that
// line's second name and never a line of its own (Neil, 12/31/2026: "sort that
// out without confusing the dropdown list"). What the U.S. Rule adds is in
// buildSchedule: interest left unpaid is never added to the balance.
// `hint` is what the form says under the picker.
export const DAY_COUNTS = [
  { key: '30/360', label: '30/360', hint: 'Every month is 30 days: the same interest whatever the month. Most home loans' },
  { key: 'actual/360', label: 'Actual/360 (365/360 U.S. Rule)', hint: 'The days in the period over 360: about 5 more days of interest a year. Most bank commercial loans. Interest a payment does not cover is carried, with no interest on it' },
  { key: 'actual/365', label: 'Actual/365', hint: 'The days in the period over 365, leap years too' },
  { key: 'actual/actual', label: 'Actual/Actual', hint: 'The days in the period over the days in the year: 366 in a leap year' },
  { key: '30e/360', label: '30E/360 (European)', hint: 'As 30/360, with a 31st always read as the 30th. Differs only in a first period that is not a whole month' },
];
export const dayCountOf = (key) => DAY_COUNTS.find((d) => d.key === key) || DAY_COUNTS[0];

// How each payment pays the principal down.
export const PAYMENT_TYPES = [
  { key: 'level', label: 'Level Payment', hint: 'Principal and interest, the same amount each time' },
  { key: 'principal', label: 'Fixed Principal Plus Interest', hint: 'The same principal each time; the payment falls as the interest does' },
  { key: 'interest', label: 'Interest Only', hint: 'The whole principal is due at maturity' },
];
// What the level payment is worked out from.
export const PAYMENT_SIZING = [
  { key: 'standard', label: 'Standard (30/360)', hint: 'How most notes set it. With Actual/360 it leaves a balance at the end' },
  { key: 'exact', label: 'Pays Off Exactly', hint: 'Sized on the day count, so nothing is left at the end of the amortization' },
  { key: 'typed', label: 'From the Note', hint: 'Type the payment in the loan documents' },
];

/** How a built schedule was worked out, in words: "Actual/360, Level Payment". */
export function methodWords(params = {}) {
  const type = PAYMENT_TYPES.find((t) => t.key === params.paymentType) || PAYMENT_TYPES[0];
  const sized = type.key === 'level' && (params.paymentSizing === 'exact' || params.paymentSizing === 'typed') ? PAYMENT_SIZING.find((t) => t.key === params.paymentSizing).label : '';
  const f = frequencyOf(params.frequency);
  return [dayCountOf(params.dayCount).label, type.label, sized, f.months > 1 ? f.label : ''].filter(Boolean).join(', ');
}

/** The years of interest between two payment dates under a day count. `whole`:
 *  the period is whole months (`months` of them), which is 30 days each under
 *  the 30/360 methods whatever the dates - Jan 31 to Feb 28 is a full month. */
export function periodYears(dayCount, from, to, whole = false, months = 1) {
  switch (dayCount) {
    case 'actual/360': return actualDays(from, to) / 360;
    case 'actual/365': return actualDays(from, to) / 365;
    case 'actual/actual': return actualActualYears(from, to);
    case '30e/360': return whole ? months / 12 : days30E360(from, to) / 360;
    default: return whole ? months / 12 : days360(from, to) / 360;
  }
}

/**
 * The schedule of a loan.
 *   principal         the amount funded
 *   ratePct           annual note rate, %
 *   termMonths        months to maturity (the last payment)
 *   amortMonths       months the payment is sized over - more than the term
 *                     leaves a balloon at maturity (e.g. 10-year term on a
 *                     30-year amortization); defaults to the term
 *   ioMonths          interest-only months first; the amortizing payment is
 *                     then sized over amortMonths from the end of them. A
 *                     payment typed from the note is not sized over anything
 *   frequency         monthly (default) | quarterly | semiannual | annual; the
 *                     months above are whole payments
 *   firstPaymentDate  YYYY-MM-DD, then the same day each month
 *   startDate         YYYY-MM-DD the loan funded (interest runs from it to the
 *                     first payment); default one period before it
 *   dayCount          one of DAY_COUNTS
 *   paymentType       one of PAYMENT_TYPES (level when not said)
 *   paymentSizing     one of PAYMENT_SIZING (level payments only); 'typed'
 *                     takes paymentAmount
 * Interest is the balance x the rate x the period's years, to the cent. A
 * payment that does not cover it adds the rest to the balance (note
 * 'negative') - except under Actual/360, the U.S. Rule, where the rest is carried,
 * bears no interest and is paid before any principal (note 'carried'). What a
 * level payment leaves at the end of the amortization is shown as a balloon -
 * never hidden in the last payment - unless it is only the rounding to cents.
 * Returns { rows: [{ n, date, payment, interest, principal, balloon,
 * balance }], payment, ioPayment, totalInterest, totalPaid, balloon, notes,
 * errors }.
 */
export function buildSchedule(params = {}) {
  const principal = Number(params.principal) || 0;
  const ratePct = Number(params.ratePct) || 0;
  const f = frequencyOf(params.frequency);
  const termMonths = Math.floor(Number(params.termMonths) || 0);
  const type = PAYMENT_TYPES.some((t) => t.key === params.paymentType) ? params.paymentType : 'level';
  const ioMonths = type === 'interest' ? termMonths : Math.max(0, Math.floor(Number(params.ioMonths) || 0));
  const sizing = PAYMENT_SIZING.some((t) => t.key === params.paymentSizing) ? params.paymentSizing : 'standard';
  const sized = type === 'principal' || (type === 'level' && sizing !== 'typed');
  const amortMonths = (sized && Math.floor(Number(params.amortMonths) || 0)) || termMonths;
  const first = params.firstPaymentDate || '';
  const dayCount = dayCountOf(params.dayCount).key;
  const errors = [];
  if (!(principal > 0)) errors.push('Enter the principal.');
  if (ratePct < 0 || ratePct > 50) errors.push('The rate must be between 0% and 50%.');
  if (!(termMonths >= 1 && termMonths <= 1200)) errors.push('The term must be 1 to 1,200 months.');
  if (type !== 'interest') {
    if (!(amortMonths >= 1 && amortMonths <= 1200)) errors.push('The amortization must be 1 to 1,200 months.');
    if (sized && amortMonths < termMonths - ioMonths) errors.push('The amortization cannot be shorter than the amortizing part of the term.');
    if (ioMonths > termMonths) errors.push('Interest-only months cannot exceed the term.');
  }
  if (f.months > 1 && [termMonths, type === 'interest' ? 0 : amortMonths, ioMonths].some((m) => m % f.months)) errors.push(`With ${f.label.toLowerCase()} payments the months must be a multiple of ${f.months}.`);
  if (!parseIso(first)) errors.push('Enter the first payment date.');
  const funded = params.startDate && parseIso(params.startDate) ? params.startDate : '';
  if (parseIso(first) && funded && actualDays(funded, first) <= 0) errors.push('The first payment must come after the funding date.');
  const typed = Number(params.paymentAmount) || 0;
  if (type === 'level' && sizing === 'typed' && !(typed > 0)) errors.push('Enter the payment from the note.');
  const empty = { rows: [], payment: 0, ioPayment: 0, totalInterest: 0, totalPaid: 0, balloon: 0, notes: [], errors };
  if (errors.length) return empty;

  const term = termMonths / f.months; const amort = amortMonths / f.months; const io = ioMonths / f.months;
  const rate = ratePct / 100;
  const start = funded || addMonths(first, -f.months);
  const dateOf = (k) => (k ? addMonths(first, (k - 1) * f.months) : start);
  const yearsOf = (k) => periodYears(dayCount, dateOf(k - 1), dateOf(k), k > 1 || start === addMonths(first, -f.months), f.months);

  let level = 0;
  if (type === 'principal') level = round2(principal / amort);
  else if (type === 'level') {
    if (sizing === 'typed') level = round2(typed);
    else if (sizing === 'exact') {
      // The payment whose value today, period by period, is the principal.
      let discount = 1; let worth = 0;
      for (let k = io + 1; k <= io + amort; k += 1) { discount /= 1 + rate * yearsOf(k); worth += discount; }
      level = round2(principal / worth);
    } else level = round2(pmt(principal, rate / f.perYear, amort));
  }
  const rows = [];
  const notes = [];
  let bal = principal;
  let ioPayment = 0;
  const usRule = dayCount === 'actual/360';
  let unpaid = 0;                 // U.S. Rule: interest carried from the payments before
  for (let k = 1; k <= term && bal > 0.004; k += 1) {
    let interest = round2(bal * rate * yearsOf(k) + unpaid);
    unpaid = 0;
    let principalPart; let payment;
    if (k <= io) {
      principalPart = 0;
      payment = interest;
      if (!ioPayment) ioPayment = interest;
    } else {
      principalPart = type === 'principal' ? level : round2(level - interest);
      payment = type === 'principal' ? round2(level + interest) : level;
      // The payment that finishes the loan: it owes no more than the balance, and
      // it takes the cents that rounding left behind (at most 2% of a payment).
      const left = round2(bal - principalPart);
      if (left < 0 || (k === term && left <= Math.max(1, level * 0.02))) {
        principalPart = round2(bal);
        payment = round2(interest + principalPart);
      }
    }
    if (usRule && principalPart < 0) {
      if (!notes.length) notes.push({ key: 'carried', n: k, amount: -principalPart });
      if (k === term) payment = interest;            // nothing to carry it to: due with the loan
      else { unpaid = -principalPart; interest = payment; }
      principalPart = 0;
    }
    if (principalPart < 0 && !notes.length) notes.push({ key: 'negative', n: k, amount: -principalPart });
    bal = round2(bal - principalPart);
    let balloon = 0;
    if (k === term && bal > 0.004) {
      balloon = bal;
      bal = 0;
    }
    rows.push({ n: k, date: dateOf(k), payment, interest, principal: principalPart, balloon, balance: bal });
  }
  const totalInterest = round2(rows.reduce((s, r) => s + r.interest, 0));
  const totalPaid = round2(rows.reduce((s, r) => s + r.payment + r.balloon, 0));
  const balloon = rows.length ? rows[rows.length - 1].balloon : 0;
  const paying = rows[io];
  return { rows, payment: type === 'principal' ? paying?.payment || 0 : level, principalPayment: type === 'principal' ? level : 0, ioPayment, totalInterest, totalPaid, balloon, notes, errors };
}

/** Totals of a schedule's columns (any source). */
export function scheduleTotals(rows = []) {
  const t = { payment: 0, interest: 0, principal: 0, balloon: 0 };
  for (const r of rows) for (const k of Object.keys(t)) t[k] += Number(r[k]) || 0;
  for (const k of Object.keys(t)) t[k] = round2(t[k]);
  return t;
}

/** Payments whose balance is not the one before it less the principal and the
 *  balloon (more than 2 cents out): a bank's file read with a wrong column, or
 *  one that does not add up. [{ n, date, by }] */
export function footingGaps(rows = []) {
  const out = [];
  rows.forEach((r, i) => {
    if (!i) return;
    const by = round2(r.balance - (rows[i - 1].balance - r.principal - (r.balloon || 0)));
    if (Math.abs(by) > 0.02) out.push({ n: r.n, date: r.date, by });
  });
  return out;
}

/** What the schedule says is owed at the end of `month` - a month (YYYY-MM) or
 *  a day (YYYY-MM-DD): the balance after the last payment dated in or before
 *  it; before the first
 *  payment, the starting balance. Mirrors expected_balance in
 *  routers/accounting_loan_plans.py. */
export function expectedBalanceAt(rows = [], month) {
  if (!rows.length) return null;
  let last = null;
  for (const r of rows) {
    if (String(r.date).slice(0, String(month).length) <= month) last = r;
    else break;
  }
  if (!last) return { balance: round2(rows[0].balance + rows[0].principal + (rows[0].balloon || 0)), asOf: null, n: 0 };
  return { balance: last.balance, asOf: last.date, n: last.n };
}

// ── The bank's file ─────────────────────────────────────────────────────────
/** A cell as a number: 1234.5, "$1,234.50", "(1,234.50)" (negative), "-"
 *  (zero). null when it is not a number at all. */
export function parseNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v ?? '').trim();
  if (!s) return null;
  if (/^[-–—]$/.test(s)) return 0;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[$,\s]/g, '').replace(/^USD/i, '');
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (!/^-?\d*\.?\d+$/.test(s)) return null;
  const n = Number(s);
  return neg ? -n : n;
}

/** A cell as YYYY-MM-DD: an Excel serial day, a Date, "MM/DD/YYYY" (US, the
 *  banks' format), "M/D/YY", "YYYY-MM-DD" or "Jan 1, 2026". '' when not a
 *  date. */
export function parseDateCell(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return iso(v.getFullYear(), v.getMonth() + 1, v.getDate());
  if (typeof v === 'number') {
    if (v < 20000 || v > 80000) return '';     // 1954 - 2119: anything else is an amount, not a day
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  const s = String(v ?? '').trim();
  if (!s) return '';
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) { const out = iso(Number(m[1]), Number(m[2]), Number(m[3])); return parseIso(out) ? out : ''; }
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const out = iso(y, Number(m[1]), Number(m[2]));
    return parseIso(out) ? out : '';
  }
  if (/[a-z]{3}/i.test(s) && /\d{4}/.test(s)) {
    const t = new Date(s);
    if (!Number.isNaN(t.getTime())) return iso(t.getFullYear(), t.getMonth() + 1, t.getDate());
  }
  return '';
}

export const SCHEDULE_FIELDS = [
  { key: 'date', label: 'Date', re: /date|due|period end|pmt dt/i, required: true },
  { key: 'payment', label: 'Payment', re: /^(?!.*(#|\bno\b|number|count)).*(payment|pmt|installment|total due|amount due|debt service)/i },
  { key: 'interest', label: 'Interest', re: /interest|int\b/i },
  { key: 'principal', label: 'Principal', re: /principal|prin\b/i },
  { key: 'balloon', label: 'Balloon', re: /balloon|maturity pay/i },
  { key: 'balance', label: 'Balance', re: /balance|outstanding|remaining|ending|end bal/i, required: true },
];

/** The row of a sheet that holds the column titles: the first one where at
 *  least three cells name a schedule column. 0 when none does. */
export function findHeaderRow(matrix = []) {
  for (let i = 0; i < Math.min(matrix.length, 40); i += 1) {
    const cells = (matrix[i] || []).map((c) => String(c ?? ''));
    const hits = SCHEDULE_FIELDS.filter((f) => cells.some((c) => c && f.re.test(c) && parseNumber(c) == null)).length;
    if (hits >= 3) return i;
  }
  return 0;
}

const OPENING = /\b(beginning|begin|beg|opening|starting|start|previous|prior)\b.*\bbal/i;

/** Which column is which, from the titles: { date: 0, payment: 2, ... }, -1
 *  for a column not found. A title is used once - "Principal Balance" is the
 *  balance only when no plainer balance column exists, so the specific
 *  words are matched first. */
export function guessColumns(headers = []) {
  const titles = headers.map((h) => String(h ?? '').trim());
  const used = new Set();
  const out = {};
  const order = ['balloon', 'balance', 'interest', 'principal', 'payment', 'date'];
  for (const key of order) {
    const f = SCHEDULE_FIELDS.find((x) => x.key === key);
    let idx = -1;
    // The balance is what is owed AFTER the payment: a "Beginning Balance"
    // column is taken only when the file has no other.
    if (key === 'balance' && titles.some((t) => f.re.test(t) && !OPENING.test(t))) titles.forEach((t, i) => { if (OPENING.test(t)) used.add(i); });
    // Prefer a title that matches only this field.
    titles.forEach((t, i) => {
      if (idx !== -1 || used.has(i) || !t || !f.re.test(t)) return;
      const others = SCHEDULE_FIELDS.filter((x) => x.key !== key && x.re.test(t)).length;
      if (!others) idx = i;
    });
    if (idx === -1) titles.forEach((t, i) => { if (idx === -1 && !used.has(i) && t && f.re.test(t)) idx = i; });
    if (idx !== -1) used.add(idx);
    out[key] = idx;
  }
  return out;
}

/** The schedule rows from the sheet below its header row, with the mapped
 *  columns. A row without a date or a balance (a title, a blank, a Totals
 *  line) is skipped. A missing principal is payment less interest, a missing
 *  interest payment less principal, a missing payment the two together. */
export function rowsFromMatrix(matrix = [], headerRow = 0, map = {}) {
  const col = (r, key) => (map[key] != null && map[key] >= 0 ? r[map[key]] : undefined);
  const rows = [];
  let skipped = 0;
  for (const r of matrix.slice(headerRow + 1)) {
    if (!r || !r.some((c) => c !== '' && c != null)) continue;
    const date = parseDateCell(col(r, 'date'));
    const balance = parseNumber(col(r, 'balance'));
    if (!date || balance == null) { skipped += 1; continue; }
    let payment = parseNumber(col(r, 'payment'));
    let interest = parseNumber(col(r, 'interest'));
    let principal = parseNumber(col(r, 'principal'));
    const balloon = parseNumber(col(r, 'balloon')) || 0;
    if (principal == null && payment != null && interest != null) principal = payment - interest;
    if (interest == null && payment != null && principal != null) interest = payment - principal;
    if (payment == null && principal != null && interest != null) payment = principal + interest;
    rows.push({ date, payment: round2(payment), interest: round2(interest), principal: round2(principal), balloon: round2(balloon), balance: round2(Math.abs(balance)) });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { rows: rows.map((r, i) => ({ n: i + 1, ...r })), skipped };
}

// ── Stress ──────────────────────────────────────────────────────────────────
export const SHOCKS = [100, 200, 300];
const DEFAULT_AMORT = 300;   // 25 years when nothing says otherwise

/** Twelve months of payments on `balance` at `ratePct`: interest only, or the
 *  level payment over `amortMonths`. */
export function annualDebtService({ balance, ratePct, amortMonths = DEFAULT_AMORT, interestOnly = false }) {
  const b = Math.max(0, Number(balance) || 0);
  const r = Math.max(0, Number(ratePct) || 0) / 100;
  if (interestOnly) return round2(b * r);
  return round2(pmt(b, r / 12, Math.max(1, Number(amortMonths) || DEFAULT_AMORT)) * 12);
}

/** The rate (%) at which `ds(rate)` reaches `target`, by bisection (debt
 *  service only grows with the rate). null when even 0% is too much; 'above'
 *  when even `hi`% still fits. */
export function solveRate(ds, target, hi = 50) {
  if (!(target > 0) || ds(0) > target) return null;
  if (ds(hi) <= target) return 'above';
  let lo = 0; let up = hi;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + up) / 2;
    if (ds(mid) > target) up = mid; else lo = mid;
  }
  return Math.round(lo * 1000) / 1000;
}

/** Is the payment on file interest only: within 4% of a month's interest (the
 *  rule the Amortization form opens with)? Such a loan was sized as if it paid
 *  down over 25 years, so its debt service read about 30% too high. */
export function paysInterestOnly(loan) {
  const l = normalizeLoan(loan);
  const interest = l.balance > 0 && l.ratePct > 0 ? (l.balance * l.ratePct) / 1200 : 0;
  return !!interest && l.monthlyPi > 0 && Math.abs(l.monthlyPi / interest - 1) <= 0.04;
}

/** The amortization the stress test sizes the payment over: what was typed,
 *  else what the loan's monthly P&I implies, else 25 years. */
export function stressAmortMonths(loan, typed) {
  if (Number(typed) > 0) return Math.floor(Number(typed));
  const l = normalizeLoan(loan);
  return impliedRemainingMonths(l.balance, l.ratePct, l.monthlyPi) || DEFAULT_AMORT;
}

/**
 * One loan under a rate shock.
 *   balance, ratePct     today
 *   shockBps             the rise, in basis points (100 = 1.00%)
 *   noi                  annual net operating income that services it
 *   covenant             the DSCR minimum (1.35 = NOI 35% over debt service)
 *   rateType             'floating' - the shock reaches the payment now;
 *                        'fixed' - the payment holds until maturity, and the
 *                        shocked figures are what a refinance would cost
 *   amortMonths          remaining amortization the payment is sized over
 *   interestOnly         the payment is interest only
 */
export function stressLoan({ balance, ratePct, shockBps = 0, noi, covenant = 1.35, rateType = 'floating', amortMonths = DEFAULT_AMORT, interestOnly = false }) {
  const base = Number(ratePct) || 0;
  const stressedRate = Math.round((base + (Number(shockBps) || 0) / 100) * 1000) / 1000;
  const ds = (rate) => annualDebtService({ balance, ratePct: rate, amortMonths, interestOnly });
  const cov = Number(covenant) > 0 ? Number(covenant) : 1.35;
  const income = Number(noi) || 0;
  const baseDebtService = ds(base);
  const shocked = ds(Math.max(0, stressedRate));
  const floating = rateType !== 'fixed';
  const debtService = floating ? shocked : baseDebtService;
  const dscr = (d) => (d > 0 ? Math.round((income / d) * 100) / 100 : null);
  const breakEven = solveRate(ds, income / cov);
  const cushion = round2(income - cov * debtService);
  return {
    baseRate: base,
    stressedRate,
    floating,
    baseDebtService,
    debtService,
    refinanceDebtService: shocked,
    dscrBase: dscr(baseDebtService),
    dscr: dscr(debtService),
    dscrAtRefinance: dscr(shocked),
    covenant: cov,
    pass: debtService > 0 ? income / debtService >= cov : true,
    passAtRefinance: shocked > 0 ? income / shocked >= cov : true,
    increase: round2(debtService - baseDebtService),
    cushion,
    cushionPct: income > 0 ? Math.round((cushion / income) * 1000) / 10 : null,
    breakEvenRate: breakEven,
    headroomBps: typeof breakEven === 'number' ? Math.round((breakEven - base) * 100) : breakEven,
  };
}

/**
 * Every loan under the same shock, entity by entity: an entity's NOI services
 * all of its loans (the Loans review's DSCR is the entity's NOI over the
 * entity's whole debt service - what a lender looks at), so a property passes
 * or fails as one. `opts` = { shockBps, overrides: { [loanId]: { noi?,
 * rateType?, amortMonths? } } }; an entity's NOI is the first loan's NOI
 * (the review gives every loan of an entity the same figure) unless
 * `entityNoi` has one. An entity with NO figure - or one `entityNoi` says is
 * null - is not judged: pass, dscr and cushion are null, never "0.00x, fails".
 */
export function stressPortfolio(loans = [], { shockBps = 0, overrides = {}, entityNoi = {} } = {}) {
  const groups = new Map();
  for (const raw of loans) {
    const l = normalizeLoan(raw);
    const key = l.entityCode || l.entityName || String(l.id);
    if (!groups.has(key)) groups.set(key, { entityCode: key, entityName: l.entityName || key, loans: [], noi: null, covenant: 0 });
    const g = groups.get(key);
    const o = overrides[l.id] || {};
    const amortMonths = stressAmortMonths(raw, o.amortMonths);
    const rateType = o.rateType || l.rateType;
    const stressedRate = Math.max(0, (l.ratePct || 0) + (Number(shockBps) || 0) / 100);
    const interestOnly = paysInterestOnly(raw);
    const base = annualDebtService({ balance: l.balance, ratePct: l.ratePct || 0, amortMonths, interestOnly });
    const shocked = annualDebtService({ balance: l.balance, ratePct: stressedRate, amortMonths, interestOnly });
    g.loans.push({ ...l, rateType, amortMonths, interestOnly, baseDebtService: base, debtService: rateType === 'fixed' ? base : shocked, refinanceDebtService: shocked, missingRate: l.ratePct == null });
    if (g.noi == null && l.noiT12 != null) g.noi = l.noiT12;
    g.covenant = Math.max(g.covenant, l.covenant || 1.35);
  }
  const entities = [];
  for (const g of groups.values()) {
    const typed = Object.hasOwn(entityNoi, g.entityCode) ? entityNoi[g.entityCode] : g.noi;
    const noi = typed == null || typed === '' ? null : Number(typed);
    const baseDS = round2(g.loans.reduce((s, l) => s + l.baseDebtService, 0));
    const ds = round2(g.loans.reduce((s, l) => s + l.debtService, 0));
    const dsAt = (bps) => g.loans.reduce((s, l) => s + (l.rateType === 'fixed' ? l.baseDebtService
      : annualDebtService({ balance: l.balance, ratePct: Math.max(0, (l.ratePct || 0) + bps / 100), amortMonths: l.amortMonths, interestOnly: l.interestOnly })), 0);
    // The shock (bps) at which the entity's DSCR falls to the covenant; fixed
    // loans do not move, so a fully fixed entity has no break-even.
    const anyFloating = g.loans.some((l) => l.rateType !== 'fixed');
    const be = noi == null ? null : anyFloating ? solveRate((pct) => dsAt(pct * 100), noi / g.covenant, 50) : 'above';
    entities.push({
      entityCode: g.entityCode, entityName: g.entityName, loans: g.loans, noi: noi == null ? null : round2(noi), covenant: g.covenant,
      baseDebtService: baseDS, debtService: ds,
      dscrBase: noi != null && baseDS > 0 ? Math.round((noi / baseDS) * 100) / 100 : null,
      dscr: noi != null && ds > 0 ? Math.round((noi / ds) * 100) / 100 : null,
      pass: noi == null ? null : ds > 0 ? noi / ds >= g.covenant : true,
      cushion: noi == null ? null : round2(noi - g.covenant * ds),
      breakEvenShockBps: typeof be === 'number' ? Math.round(be * 100) : be,
    });
  }
  const place = (e) => (e.pass === false ? 0 : e.pass == null ? 1 : 2);   // failing, then not judged, then passing
  entities.sort((a, b) => place(a) - place(b) || (a.dscr ?? 99) - (b.dscr ?? 99));
  const totals = {
    entities: entities.length,
    loans: loans.length,
    balance: round2(entities.reduce((s, e) => s + e.loans.reduce((t, l) => t + l.balance, 0), 0)),
    noi: round2(entities.reduce((s, e) => s + (e.noi || 0), 0)),
    baseDebtService: round2(entities.reduce((s, e) => s + e.baseDebtService, 0)),
    debtService: round2(entities.reduce((s, e) => s + e.debtService, 0)),
    failing: entities.filter((e) => e.pass === false).length,
    noNoi: entities.filter((e) => e.noi == null).length,
  };
  // Over the entities that have an NOI: one without would only drag it down.
  const judged = entities.reduce((s, e) => s + (e.noi == null ? 0 : e.debtService), 0);
  totals.dscr = judged > 0 ? Math.round((totals.noi / judged) * 100) / 100 : null;
  return { entities, totals };
}

// ── Loan Planning (Charmi, item 25, Oct 15) ─────────────────────────────────
// "New Loan Planning / Mortgage Calculator": a loan not taken yet - sized from
// a loan amount or a purchase price and down payment, paid monthly (or
// quarterly / semiannually / annually), with interest-only months first and a
// balloon when the term ends before the amortization does. Interest is the
// note rate over the payments per year on the balance (a full period each
// time - the 30/360 figure a quote is made on). The rows have the shape the
// Amortization screen uses, so one table and one export serve both.

export const FREQUENCIES = [
  { key: 'monthly', label: 'Monthly', perYear: 12, months: 1 },
  { key: 'quarterly', label: 'Quarterly', perYear: 4, months: 3 },
  { key: 'semiannual', label: 'Semiannual', perYear: 2, months: 6 },
  { key: 'annual', label: 'Annual', perYear: 1, months: 12 },
];
export const frequencyOf = (key) => FREQUENCIES.find((f) => f.key === key) || FREQUENCIES[0];

const num0 = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? 0 : Number(v));

/** The amount borrowed: typed, or the purchase price less the down payment. */
export function planLoanAmount({ usePurchase = false, loanAmount, purchasePrice, downPct } = {}) {
  if (usePurchase) return round2(Math.max(0, num0(purchasePrice) * (1 - num0(downPct) / 100)));
  return round2(Math.max(0, num0(loanAmount)));
}

// ── The Loan Calculator's sections (Neil, Oct 16) ───────────────────────────
// Residential and Commercial are the basic calculators (at most ten inputs:
// amount, fixed / variable, the rate - or the index and margin - amortization,
// term, interest-only months, frequency, start date); Commercial's term is
// usually shorter than its amortization, which leaves a balloon. Other is the
// fully customizable one: a purchase price and down payment, closing costs
// and points, an extra principal payment every period, one-time extra
// payments, and rate periods (from payment N the rate is R).
export const PLAN_KINDS = [
  { key: 'residential', label: 'Residential' },
  { key: 'commercial', label: 'Commercial' },
  { key: 'other', label: 'Other' },
];
// A variable rate is an index plus a margin; the index can be pulled live.
export const RATE_INDEXES = [
  { key: 'sofr', label: 'SOFR' },
  { key: 'treasury10', label: '10-Year Treasury' },
  { key: 'prime', label: 'Prime' },
  { key: 'custom', label: 'Custom' },
];
const OTHER_ONLY = (p) => !!p.usePurchase || num0(p.closingCosts) > 0 || num0(p.pointsPct) > 0 || num0(p.extraPayment) > 0
  || (Array.isArray(p.extraPayments) && p.extraPayments.length > 0) || (Array.isArray(p.ratePeriods) && p.ratePeriods.length > 0);

/** The section a plan belongs in: its own, or - for a plan saved before the
 *  sections - Other when it uses an Other-only input, Commercial when its
 *  term leaves a balloon, else Residential. */
export function planKind(p = {}) {
  if (PLAN_KINDS.some((k) => k.key === p.kind)) return p.kind;
  if (OTHER_ONLY(p)) return 'other';
  const amort = num0(p.amortYears);
  const term = num0(p.termYears) || amort;
  return term > 0 && term < amort ? 'commercial' : 'residential';
}

/** The note rate the plan is worked at: typed (fixed), or index + margin (variable). */
export function planRate(p = {}) {
  if (p.rateType === 'variable') return Math.max(0, Math.round((num0(p.indexRatePct) + num0(p.marginPct)) * 10000) / 10000);
  return num0(p.ratePct);
}

/**
 * A planned loan, worked out.
 *   kind           residential | commercial | other (planKind): the Other-only
 *                  inputs below count in Other only
 *   loanAmount | usePurchase + purchasePrice + downPct
 *   ratePct        annual note rate, % - or rateType 'variable' with
 *                  indexRatePct + marginPct (planRate)
 *   amortYears     years the payment is sized over
 *   termYears      years to maturity (default the amortization); shorter
 *                  leaves a balloon
 *   ioMonths       interest-only months first (rounded up to whole payments);
 *                  the amortizing payment is then sized over the full
 *                  amortization from the end of them
 *   frequency      monthly (default) | quarterly | semiannual | annual
 *   startDate      YYYY-MM-DD funded; the first payment one period later
 *   closingCosts   $; pointsPct  % of the loan amount
 *   extraPayment   $ of extra principal with every amortizing payment
 *   extraPayments  [{ n, amount }] one-time extra principal with payment n
 *   ratePeriods    [{ fromPayment, ratePct }] the rate from that payment on;
 *                  the payment is re-sized over what is left of the
 *                  amortization
 * Returns the schedule rows [{ n, date, payment, interest, principal, extra,
 * balloon, balance }] and the headline figures - with the interest-expense
 * figures (the interest-only payment at the rate, interest in the first
 * year and per year on average, total interest) - or `errors`.
 */
export function mortgagePlan(rawParams = {}) {
  const kind = planKind(rawParams);
  // A basic section ignores what only Other shows (switching sections must
  // not leave a hidden input changing the figures).
  const params = kind === 'other' ? rawParams : { ...rawParams, usePurchase: false, closingCosts: 0, pointsPct: 0, extraPayment: 0, extraPayments: [], ratePeriods: [] };
  const f = frequencyOf(params.frequency);
  const amount = planLoanAmount(params);
  const ratePct = planRate(params);
  const amortYears = num0(params.amortYears);
  const termYears = num0(params.termYears) || amortYears;
  const ioMonths = Math.max(0, Math.floor(num0(params.ioMonths)));
  const nAmort = Math.round(amortYears * f.perYear);
  const nTerm = Math.round(termYears * f.perYear);
  const nIo = Math.ceil(ioMonths / f.months);
  const start = parseIso(params.startDate) ? params.startDate : '';
  const errors = [];
  if (!(amount > 0)) errors.push(params.usePurchase ? 'Enter the purchase price (and a down payment under 100%).' : 'Enter the loan amount.');
  if (ratePct < 0 || ratePct > 50) errors.push('The rate must be between 0% and 50%.');
  if (!(nAmort >= 1) || amortYears > 100) errors.push('The amortization must be at least one payment and at most 100 years.');
  if (!(nTerm >= 1) || termYears > 100) errors.push('The term must be at least one payment and at most 100 years.');
  if (nIo > nTerm && nTerm >= 1) errors.push('Interest-only months cannot exceed the term.');
  if (params.rateType === 'variable' && (params.indexRatePct === '' || params.indexRatePct == null)) errors.push('Enter the index rate (or pull it live).');
  const steps = (Array.isArray(params.ratePeriods) ? params.ratePeriods : [])
    .filter((s) => s && s.ratePct !== '' && s.ratePct != null && !Number.isNaN(Number(s.ratePct)))
    .map((s) => ({ from: Math.floor(num0(s.fromPayment)), rate: num0(s.ratePct) })).filter((s) => s.from >= 1);
  if (steps.some((s) => s.rate < 0 || s.rate > 50)) errors.push('A rate period\'s rate must be between 0% and 50%.');
  const extras = new Map();
  (Array.isArray(params.extraPayments) ? params.extraPayments : []).forEach((e) => {
    const n = Math.floor(num0(e.n));
    if (n >= 1 && num0(e.amount) > 0) extras.set(n, (extras.get(n) || 0) + num0(e.amount));
  });
  const extraEach = Math.max(0, num0(params.extraPayment));
  const points = round2(amount * num0(params.pointsPct) / 100);
  const closingCosts = round2(num0(params.closingCosts));
  const price = params.usePurchase ? round2(num0(params.purchasePrice)) : null;
  const r0 = ratePct / 100 / f.perYear;
  const base = {
    kind, rate: ratePct, rateType: params.rateType === 'variable' ? 'variable' : 'fixed',
    // Interest expense only (Neil, Oct 16): what a payment of interest alone
    // would be at the starting rate, per payment, per month and per year.
    interestOnlyPayment: round2(amount * r0), interestOnlyMonthly: round2((amount * ratePct) / 100 / 12), interestOnlyAnnual: round2((amount * ratePct) / 100),
    firstYearInterest: 0, avgAnnualInterest: 0, totalExtra: 0,
    amount, frequency: f, rows: [], payment: 0, ioPayment: 0, monthlyPayment: 0, annualDebtService: 0, ioAnnualDebtService: 0,
    firstYearDebtService: 0, totalInterest: 0, totalPaid: 0, balloon: 0, maturityDate: '', payments: 0, ioPayments: nIo,
    points, closingCosts, upfrontCosts: round2(points + closingCosts), netProceeds: round2(amount - points - closingCosts),
    purchasePrice: price, downPayment: price != null ? round2(price - amount) : null, ltvPct: price ? Math.round((amount / price) * 10000) / 100 : null,
    cashToClose: price != null ? round2(price - amount + points + closingCosts) : null, errors,
  };
  if (errors.length) return base;

  let r = r0;
  const stepAt = new Map(steps.map((s) => [s.from, s.rate / 100 / f.perYear]));
  // The level payment is sized when amortizing starts and again whenever a
  // rate period starts, over what is left of the amortization.
  let level = round2(pmt(amount, r, nAmort));
  const firstLevel = { value: null };
  const fullyAmortizing = nIo + nAmort <= nTerm;
  const rows = [];
  let bal = amount;
  let ioPayment = 0;
  for (let k = 1; k <= nTerm && bal > 0.004; k += 1) {
    const stepped = stepAt.has(k) && stepAt.get(k) !== r;
    if (stepAt.has(k)) r = stepAt.get(k);
    if (k === nIo + 1 || (stepped && k > nIo)) level = round2(pmt(bal, r, Math.max(1, nIo + nAmort - (k - 1))));
    if (k === nIo + 1 && firstLevel.value == null) firstLevel.value = level;
    const interest = round2(bal * r);
    let principal; let payment; let extra = 0;
    if (k <= nIo) {
      principal = 0;
      payment = interest;
      if (!ioPayment) ioPayment = interest;
    } else {
      payment = level;
      principal = round2(payment - interest);
      // The last amortizing payment (or one that overpays) clears what the
      // cents left behind.
      if (principal >= bal - 0.004 || (k === nIo + nAmort && fullyAmortizing)) {
        principal = round2(bal);
        payment = round2(interest + principal);
      } else {
        // Extra principal (Other): every payment's, and a one-time one.
        extra = round2(Math.min(bal - principal, extraEach + (extras.get(k) || 0)));
        principal = round2(principal + extra);
        payment = round2(payment + extra);
      }
    }
    bal = round2(bal - principal);
    let balloon = 0;
    if (k === nTerm && bal > 0.004) { balloon = bal; bal = 0; }
    rows.push({ n: k, date: start ? addMonths(start, k * f.months) : '', payment, interest, principal, extra, balloon, balance: bal });
  }
  const sum = (list, key) => round2(list.reduce((s, x) => s + x[key], 0));
  const amortizing = nIo >= nTerm ? ioPayment : (firstLevel.value ?? level);
  const totalInterest = sum(rows, 'interest');
  return {
    ...base,
    rows,
    payments: rows.length,
    payment: amortizing,
    ioPayment,
    monthlyPayment: round2((amortizing * f.perYear) / 12),
    annualDebtService: round2(amortizing * f.perYear),
    ioAnnualDebtService: round2(ioPayment * f.perYear),
    firstYearDebtService: sum(rows.slice(0, f.perYear), 'payment'),
    totalInterest,
    firstYearInterest: sum(rows.slice(0, f.perYear), 'interest'),
    avgAnnualInterest: rows.length ? round2((totalInterest * f.perYear) / rows.length) : 0,
    totalExtra: sum(rows, 'extra'),
    totalPaid: round2(sum(rows, 'payment') + sum(rows, 'balloon')),
    balloon: rows.length ? rows[rows.length - 1].balloon : 0,
    maturityDate: rows.length ? rows[rows.length - 1].date : '',
  };
}

/** The schedule rolled up by calendar year (by loan year when the rows have
 *  no dates): payments, interest, principal, balloon and the year-end balance. */
export function yearlySchedule(rows = [], perYear = 12) {
  const by = new Map();
  rows.forEach((r, i) => {
    const year = r.date ? Number(String(r.date).slice(0, 4)) : Math.floor(i / perYear) + 1;
    if (!by.has(year)) by.set(year, { year, payments: 0, payment: 0, interest: 0, principal: 0, balloon: 0, balance: 0 });
    const y = by.get(year);
    y.payments += 1;
    for (const k of ['payment', 'interest', 'principal', 'balloon']) y[k] += Number(r[k]) || 0;
    y.balance = r.balance;
  });
  return [...by.values()].map((y) => ({ ...y, payment: round2(y.payment), interest: round2(y.interest), principal: round2(y.principal), balloon: round2(y.balloon) }));
}

/** The largest loan the NOI supports at `dscr` (1.25 = NOI 25% over debt
 *  service) after the debt service already carried: the payment it leaves
 *  room for, as a loan at the rate over the amortization (or interest only).
 *  0 when there is no room. */
export function maxLoanForDscr({ noi, dscr = 1.25, ratePct, amortYears, frequency = 'monthly', existingDebtService = 0, interestOnly = false } = {}) {
  const f = frequencyOf(frequency);
  const target = num0(dscr) > 0 ? num0(dscr) : 1.25;
  const room = num0(noi) / target - num0(existingDebtService);
  if (!(room > 0)) return 0;
  const r = num0(ratePct) / 100 / f.perYear;
  const per = room / f.perYear;
  if (interestOnly) return r > 0 ? round2(per / r) : 0;
  const n = Math.round(num0(amortYears) * f.perYear);
  if (!(n >= 1)) return 0;
  return round2(r ? (per * (1 - (1 + r) ** -n)) / r : per * n);
}

/** The first day of the twelve months that end on `to` (the T12 window). */
export function t12From(to) {
  const back = addMonths(to, -12);
  if (!back) return '';
  const d = new Date(`${back}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** A loan the entity owes and pays on: not one it GAVE, not an account that went
 *  the wrong way (a debit balance is money owed to it), not a closed one. */
export const owesDebt = (r) => r.kind !== 'given' && !r.debitBalance && r.isActive !== false && (Number(r.balance) || 0) > 0;

/** An entity's open loans' annual debt service today, sized the way the
 *  Stress Test sizes it (no shock); loans left out of the Stress Test stay
 *  out here too. `noRate` = how many of them have no rate typed (sized at 0%). */
export function existingDebt(loans = [], code = '', excluded = new Set()) {
  if (!code) return { debtService: 0, loans: 0, noRate: 0 };
  const mine = loans.filter((r) => normalizeLoan(r).entityCode === code && owesDebt(r) && !excluded.has(String(r.id)));
  if (!mine.length) return { debtService: 0, loans: 0, noRate: 0 };
  const e = stressPortfolio(mine, { shockBps: 0 }).entities[0];
  return { debtService: e?.baseDebtService || 0, loans: mine.length, noRate: mine.filter((r) => normalizeLoan(r).ratePct == null).length };
}

/**
 * What a planned loan does to its entity: the entity's debt service today
 * (its open loans, as the Stress Test sizes them) plus the plan's amortizing
 * debt service (and the interest-only one while that lasts) against the NOI,
 * and the most that could be borrowed at the target DSCR.
 */
export function planImpact({ plan, noi, existingDebtService = 0, dscrTarget = 1.25, ratePct, amortYears, frequency } = {}) {
  const income = noi == null || noi === '' || Number.isNaN(Number(noi)) ? null : Number(noi);
  const target = num0(dscrTarget) > 0 ? num0(dscrTarget) : 1.25;
  const existing = round2(num0(existingDebtService));
  const planDS = plan?.annualDebtService || 0;
  const total = round2(existing + planDS);
  const ratio = (d) => (income != null && d > 0 ? Math.round((income / d) * 100) / 100 : null);
  const ioTotal = plan?.ioPayments && plan?.ioAnnualDebtService ? round2(existing + plan.ioAnnualDebtService) : null;
  return {
    noi: income,
    target,
    existingDebtService: existing,
    planDebtService: planDS,
    totalDebtService: total,
    dscrBefore: ratio(existing),
    dscrLoanOnly: ratio(planDS),
    dscrAfter: ratio(total),
    dscrDuringIo: ioTotal != null ? ratio(ioTotal) : null,
    pass: income == null ? null : total > 0 ? income / total >= target : true,
    cushion: income == null ? null : round2(income - target * total),
    maxLoan: income == null ? null : maxLoanForDscr({ noi: income, dscr: target, ratePct, amortYears, frequency, existingDebtService: existing }),
    maxLoanStandalone: income == null ? null : maxLoanForDscr({ noi: income, dscr: target, ratePct, amortYears, frequency }),
  };
}
