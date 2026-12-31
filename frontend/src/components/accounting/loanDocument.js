// The lender's own amortization schedule, read by RULES (Neil, 12/31/2026:
// "it should allow us to upload the amortization schedule as a pdf or a
// document that can be used to compare or build off of with nexus"). No AI,
// nothing leaves the browser.
//
// A PDF has no columns, only lines, and every lender prints its own headings
// ("Principal Amortization", "Notional Balance", "Estimated P&I"). So the
// columns are not guessed from their titles: a schedule proves its own. The
// balance after a payment is the one before it less the principal, and the
// payment is the interest plus the principal - the columns that say so on
// nearly every line are the ones. A file whose figures do not foot is not
// read at all, and is kept as a document instead.
import { FREQUENCIES, findHeaderRow, footingGaps, guessColumns, parseDateCell, parseNumber, periodYears, round2, rowsFromMatrix } from './loanMath';

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const DATE = new RegExp(`\\b(\\d{1,2}[/-]\\d{1,2}[/-](?:\\d{4}|\\d{2})|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[ -]${MONTH}[ -]\\d{2,4}|${MONTH}\\.? \\d{1,2},? \\d{4})\\b`, 'i');
const MONEY = /\(?-?\$?\s?\d{1,3}(?:,\d{3})+(?:\.\d{2})?\)?|\(?-?\$?\s?\d+\.\d{2}\)?|(?<=\s|\$)-(?=\s|$)/g;
const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "01-Apr-20" -> 2020-04-01; every other form through parseDateCell. */
export function lineDate(text) {
  const m = new RegExp(`^(\\d{1,2})[ -](${MONTH})[ -](\\d{2,4})$`, 'i').exec(text);
  if (!m) return parseDateCell(text);
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return parseDateCell(`${MON.indexOf(m[2].slice(0, 3).toLowerCase()) + 1}/${m[1]}/${y}`);
}

const close = (a, b) => Math.abs(a - b) <= 0.021;
const share = (list, test) => (list.length ? list.filter(test).length / list.length : 0);
const NEARLY = 0.85;

/** The payments in a text's lines, or null when its figures are not a schedule. */
export function scheduleFromLines(lines = []) {
  const found = [];
  for (const raw of lines) {
    const line = String(raw || '').replace(/\s+/g, ' ').trim();
    const d = DATE.exec(line);
    const date = d && lineDate(d[1]);
    if (!date) continue;
    const nums = [...`${line.slice(0, d.index)} ${line.slice(d.index + d[0].length)}`.matchAll(MONEY)].map((m) => parseNumber(m[0])).filter((n) => n != null);
    if (nums.length) found.push({ date, nums });
  }
  // The schedule's lines carry the same number of figures; a heading, a printed-on line or a yearly total does not.
  const counts = new Map();
  found.forEach((f) => { if (f.nums.length >= 3) counts.set(f.nums.length, (counts.get(f.nums.length) || 0) + 1); });
  const width = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
  if (!width) return null;
  const seen = new Set();
  const list = found.filter((f) => f.nums.length === width)
    .filter((f) => { const k = `${f.date}|${f.nums.join('|')}`; return seen.has(k) ? false : seen.add(k); });
  if (list.length < 4) return null;
  const col = [...Array(width).keys()];
  let best = null;
  for (const balance of col) {
    for (const principal of col) {
      if (balance === principal) continue;
      // A template goes on printing lines of zeros after the loan is paid off; they prove nothing.
      const pairs = list.slice(1).map((r, i) => [list[i].nums[balance], r.nums[principal], r.nums[balance]]).filter(([before, , after]) => before !== 0 || after !== 0);
      const score = pairs.length < 3 ? 0 : share(pairs, ([before, less, after]) => close(before - less, after));
      if (score < NEARLY) continue;
      // Interest-only payments pay no principal, so every column of zeros foots: the one that moves the balance wins.
      const paid = list.filter((r) => r.nums[principal] !== 0).length;
      if (!best || paid > best.paid || (paid === best.paid && score >= best.score)) best = { score, paid, balance, principal };
    }
  }
  if (!best) return null;
  const live = list.filter((r, i) => !i || r.nums[best.balance] !== 0 || list[i - 1].nums[best.balance] !== 0);
  const rest = col.filter((i) => i !== best.balance && i !== best.principal);
  let pair = null;
  for (const payment of rest) {
    for (const interest of rest) {
      if (payment === interest) continue;
      const score = share(live, (r) => r.nums[interest] !== 0 && close(r.nums[payment], r.nums[interest] + r.nums[best.principal]));
      if (score >= NEARLY && (!pair || score > pair.score)) pair = { score, payment, interest };
    }
  }
  if (!pair) return null;
  const rows = live.map((r) => ({ date: r.date, payment: round2(r.nums[pair.payment]), interest: round2(r.nums[pair.interest]), principal: round2(r.nums[best.principal]), balloon: 0, balance: round2(Math.abs(r.nums[best.balance])) }))
    .filter((r) => r.payment || r.principal)          // the funding line, printed as a payment of zero
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows.map((r, i) => ({ n: i + 1, ...r }));
}

const median = (list) => { const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const months = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));

/**
 * What the payments themselves say about the loan: { principal, ratePct,
 * dayCount, frequency, firstPaymentDate, termMonths, ioMonths, paymentType,
 * paymentAmount }. How interest is counted is the method under which every
 * payment gives the same rate; when none does (a floating rate), the rate and
 * the method are left out rather than guessed.
 */
export function termsFromRows(rows = []) {
  if (rows.length < 4) return {};
  const first = rows[0];
  const gap = median(rows.slice(1).map((r, i) => months(rows[i].date, r.date)));
  const f = FREQUENCIES.find((x) => x.months === gap) || FREQUENCIES[0];
  // A lender that moves a payment off a weekend prints May 2 for a loan due on the 1st.
  const days = rows.map((r) => Number(r.date.slice(8, 10)));
  const due = Number(Object.entries(days.reduce((t, d) => ({ ...t, [d]: (t[d] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1])[0][0]);
  const late = days[0] - due;
  const firstPaymentDate = late > 0 && late <= 4 ? `${first.date.slice(0, 8)}${String(due).padStart(2, '0')}` : first.date;
  const out = {
    principal: round2(first.balance + first.principal + first.balloon), firstPaymentDate, frequency: f.key,
    termMonths: months(first.date, rows[rows.length - 1].date) + f.months,
  };
  let best = null;
  for (const key of ['30/360', 'actual/360', 'actual/365']) {
    const rates = rows.slice(1).map((r, i) => {
      const years = periodYears(key, rows[i].date, r.date, true, f.months);
      return rows[i].balance > 0 && years > 0 ? (r.interest / (rows[i].balance * years)) * 100 : null;
    }).filter((x) => x != null);
    const mid = median(rates);
    // Nine in ten payments must agree: half would let every 31-day month outvote the rest.
    const off = rates.map((x) => Math.abs(x - mid)).sort((a, b) => a - b)[Math.floor(rates.length * 0.9)];
    if (!best || off < best.off - 1e-6) best = { key, off, rate: mid };
  }
  if (best && best.off < 0.004) { out.dayCount = best.key; out.ratePct = Math.round(best.rate * 1000) / 1000; }
  // Interest-only payments first, as most construction and storage loans start.
  const io = rows.findIndex((r) => Math.abs(r.principal) >= 0.01);
  if (io > 0) out.ioMonths = io * f.months;
  const body = rows.slice(Math.max(io, 0), -1);
  const pay = median(body.map((r) => r.payment));
  const prin = median(body.map((r) => r.principal));
  if (share(body, (r) => Math.abs(r.principal) < 0.01) >= NEARLY) out.paymentType = 'interest';
  else if (share(body, (r) => close(r.payment, pay)) >= 0.8) { out.paymentType = 'level'; out.paymentAmount = pay; }
  else if (share(body, (r) => close(r.principal, prin)) >= NEARLY) out.paymentType = 'principal';
  return out;
}

/** The build form filled in from the lender's terms, over what it opens with. */
export function buildFrom(terms = {}, start = {}) {
  const t = Object.fromEntries(Object.entries(terms).filter(([, v]) => v != null && v !== ''));
  const out = { ...start, ioMonths: 0, ...t, startDate: '' };
  if (t.paymentAmount) out.paymentSizing = 'typed';
  if (t.paymentType === 'principal' && t.principal && t.termMonths) out.amortMonths = Math.max(t.termMonths, Number(start.amortMonths) || 0);
  return out;
}

/** Two schedules of one loan, month by month: { months, worst: { date, by } }
 *  - the balance they are furthest apart on; null when no month is on both. */
export function scheduleGap(mine = [], theirs = []) {
  const of = new Map(theirs.map((r) => [r.date.slice(0, 7), r]));
  const both = mine.filter((r) => of.has(r.date.slice(0, 7)));
  if (!both.length) return null;
  // At maturity one shows the balloon still owed and the other shows it paid: the same thing, two ways.
  const owed = (r) => r.balance + (r.balloon || 0);
  const apart = both.map((r) => [r, of.get(r.date.slice(0, 7))]).filter(([a, b]) => (owed(a) < 0.01) === (owed(b) < 0.01));
  const worst = apart.map(([a, b]) => ({ date: a.date, by: round2(owed(a) - owed(b)) })).reduce((a, b) => (Math.abs(b.by) > Math.abs(a.by) ? b : a), { date: both[0].date, by: 0 });
  return { months: both.length, worst };
}

const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || '')?.[1] || '').toLowerCase();
export const DOCUMENT_TYPES = '.pdf,.docx,.xlsx,.xls,.csv,.png,.jpg,.jpeg';
export const canKeep = (name) => DOCUMENT_TYPES.split(',').includes(`.${ext(name)}`);

/** The best schedule among a document's tables: the first whose headings and rows read as one. */
function fromTables(tables) {
  for (const matrix of tables) {
    const h = findHeaderRow(matrix);
    const { rows } = rowsFromMatrix(matrix, h, guessColumns(matrix[h] || []));
    // The columns prove themselves: a table whose balances do not follow is not read as a schedule.
    if (rows.length >= 4 && footingGaps(rows).length <= rows.length * 0.05) return rows;
  }
  return null;
}

/**
 * The lender's file, read: { kind: 'sheet', sheets, names } for a spreadsheet
 * (its columns can still be corrected by hand), else { kind: 'document', rows,
 * why } - `rows` empty when there are none to read, and `why` says so.
 */
export async function readLenderFile(file) {
  const e = ext(file.name);
  if (['xlsx', 'xls', 'csv'].includes(e)) {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const sheets = {};
    for (const n of wb.SheetNames) sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' });
    if (!wb.SheetNames.length) throw new Error('the file has no sheets');
    return { kind: 'sheet', sheets, names: wb.SheetNames };
  }
  if (e === 'pdf') {
    const { pdfLines } = await import('../../underwriting/intake/pdfReader');
    const { pages, scan } = await pdfLines(file);
    const rows = scheduleFromLines(pages.flat()) || [];
    return { kind: 'document', rows, why: rows.length ? '' : scan ? 'This PDF is a scan - a picture of the pages - so its payments cannot be read.' : 'No payment schedule that adds up was found in this PDF.' };
  }
  if (e === 'docx') {
    const mammoth = await import('mammoth');
    const { value } = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
    const doc = new DOMParser().parseFromString(value, 'text/html');
    const tables = [...doc.querySelectorAll('table')].map((t) => [...t.rows].map((r) => [...r.cells].map((c) => c.textContent.trim())));
    const rows = fromTables(tables) || scheduleFromLines([...doc.querySelectorAll('p')].map((p) => p.textContent)) || [];
    return { kind: 'document', rows, why: rows.length ? '' : 'No payment schedule was found in this document.' };
  }
  return { kind: 'document', rows: [], why: 'This is a picture, so its payments cannot be read.' };
}
