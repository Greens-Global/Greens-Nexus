// Import Hub (Neil, 10/14): a bank or brokerage statement (Fidelity, a bank's
// CSV export, or a sheet saved as XLSX) turned into an Intacct General
// Ledger journal entry import file. Everything here is pure - the screen
// (ImportHub.jsx) reads the file, these functions find the header row, guess
// the columns, read dates and amounts, and build the balanced import rows.
// Nothing is sent anywhere: the file is built in the browser and downloaded.

/** Parse CSV text (quoted fields, doubled quotes, CRLF or LF) into rows of strings. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const raw = String(text || '');
  const s = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;   // a byte-order mark
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((c) => c.trim()));
}

/** A picked file (CSV, or the first sheet of an XLSX/XLS) -> rows of trimmed strings. */
export async function readSheetFile(file) {
  const name = (file.name || '').toLowerCase();
  if (/\.(xlsx|xls)$/.test(name)) {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' }).map((r) => r.map((c) => String(c ?? '').trim()));
  }
  return parseCsv(await file.text());
}

const norm = (h) => String(h || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Header names seen on common exports, best first. Fidelity: Run Date,
// Action, Security Description, Amount ($), Settlement Date. Chase: Posting
// Date / Transaction Date, Description, Amount. Bank of America and others:
// Date, Description, Debit, Credit (or Withdrawals / Deposits).
const GUESS = {
  date: ['run date', 'posting date', 'post date', 'transaction date', 'trans date', 'date', 'settlement date', 'effective date', 'value date'],
  description: ['description', 'action', 'transaction description', 'payee', 'name', 'details', 'narrative', 'transaction'],
  memo: ['security description', 'memo', 'symbol', 'category', 'notes', 'type'],
  reference: ['check number', 'check no', 'check', 'reference', 'reference no', 'ref', 'confirmation', 'transaction id', 'id'],
  amount: ['amount', 'net amount', 'transaction amount', 'amount usd'],
  debit: ['debit', 'withdrawal', 'withdrawals', 'debits', 'payment', 'money out', 'paid out'],
  credit: ['credit', 'deposit', 'deposits', 'credits', 'money in', 'paid in'],
};

/** The first row that reads like a header: it names a date column and an amount (or debit/credit) column. */
export function findHeaderRow(rows) {
  const limit = Math.min(rows.length, 40);
  for (let i = 0; i < limit; i += 1) {
    const cells = (rows[i] || []).map(norm);
    const hasDate = cells.some((c) => GUESS.date.includes(c) || /\bdate\b/.test(c));
    const hasMoney = cells.some((c) => GUESS.amount.includes(c) || GUESS.debit.includes(c) || GUESS.credit.includes(c));
    if (hasDate && hasMoney) return i;
  }
  return 0;
}

/** Guess which column holds what, by header name. Returns indexes (-1 = none). */
export function guessColumns(header) {
  const cells = (header || []).map(norm);
  const used = new Set();
  const pick = (names) => {
    for (const n of names) {
      const i = cells.findIndex((c, idx) => c === n && !used.has(idx));
      if (i >= 0) { used.add(i); return i; }
    }
    return -1;
  };
  const date = pick(GUESS.date);
  const amount = pick(GUESS.amount);
  const debit = amount >= 0 ? -1 : pick(GUESS.debit);
  const credit = amount >= 0 ? -1 : pick(GUESS.credit);
  const description = pick(GUESS.description);
  const reference = pick(GUESS.reference);
  const memo = pick(GUESS.memo);
  return { date, description, memo, reference, amount, debit, credit, mode: amount >= 0 || (debit < 0 && credit < 0) ? 'amount' : 'split' };
}

/** "$1,234.56", "(1,234.56)", "-1234.56", "1,234.56 CR" -> number; blank or text -> null. */
export function parseAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v ?? '').trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/\s*(CR|DR)$/i.test(s)) { if (/DR$/i.test(s)) neg = !neg; s = s.replace(/\s*(CR|DR)$/i, ''); }
  s = s.replace(/[$,\s]/g, '').replace(/^USD/i, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (s.endsWith('-')) { neg = !neg; s = s.slice(0, -1); }
  if (!/^\d*\.?\d+$/.test(s)) return null;
  const n = Number(s);
  return neg ? -n : n;
}

const pad = (n) => String(n).padStart(2, '0');

/** A statement date (MM/DD/YYYY, M/D/YY, YYYY-MM-DD, an Excel serial) -> { y, m, d } or null. */
export function parseDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const dt = new Date(Math.round((v - 25569) * 86400000));
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (m) {
    let y = +m[3];
    if (y < 100) y += 2000;
    return valid(y, +m[1], +m[2]);
  }
  return null;
}
function valid(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return null;
  return { y, m, d };
}
/** { y, m, d } -> MM/DD/YYYY (the date Intacct reads, and the one Nexus shows). */
export const usDate = (p) => (p ? `${pad(p.m)}/${pad(p.d)}/${p.y}` : '');

/**
 * Statement rows -> transactions { date, description, memo, reference, amount }.
 * `amount` > 0 is money INTO the account (a deposit), < 0 money out. With
 * `flip` the signs turn over (a statement that shows withdrawals as positive).
 * Rows with no readable date or a zero amount are skipped and counted.
 */
export function readTransactions(rows, map, { flip = false } = {}) {
  const out = [];
  let skipped = 0;
  const at = (r, i) => (i >= 0 ? r[i] ?? '' : '');
  for (const [row, r] of rows.entries()) {
    const date = parseDate(at(r, map.date));
    let amount;
    if (map.mode === 'split') {
      const debit = parseAmount(at(r, map.debit));
      const credit = parseAmount(at(r, map.credit));
      amount = debit === null && credit === null ? null : Math.abs(credit || 0) - Math.abs(debit || 0);
    } else amount = parseAmount(at(r, map.amount));
    if (!date || amount === null || Math.abs(amount) < 0.005) { skipped += 1; continue; }
    out.push({
      row,               // its place in the FILE: what was picked on it stays on it when the columns change
      date,
      description: String(at(r, map.description) || '').trim(),
      memo: String(at(r, map.memo) || '').trim(),
      reference: String(at(r, map.reference) || '').trim(),
      amount: Math.round((flip ? -amount : amount) * 100) / 100,
    });
  }
  return { transactions: out, skipped };
}

/** The columns of Intacct's General Ledger journal entry import template -
 * the same header the stand-alone Import Hub's Fidelity export writes. */
export const INTACCT_JE_COLUMNS = ['DONOTIMPORT', 'JOURNAL', 'DATE', 'REVERSEDATE', 'DESCRIPTION', 'REFERENCE_NO', 'LINE_NO', 'ACCT_NO', 'LOCATION_ID', 'DEPT_ID', 'DOCUMENT', 'MEMO', 'DEBIT', 'CREDIT', 'SOURCEENTITY'];
// The template goes on in this order (Charmi's own OSM template); a file
// with a vendor or customer on any line carries it through GLENTRY_VENDORID.
const PARTNER_COLUMNS = ['CURRENCY', 'EXCH_RATE_DATE', 'EXCH_RATE_TYPE_ID', 'EXCHANGE_RATE', 'STATE', 'ALLOCATION_ID', 'BILLABLE', 'RPESENTRY', 'GLENTRY_CUSTOMERID', 'GLENTRY_VENDORID'];

const money = (n) => (n ? n.toFixed(2) : '');

/**
 * One balanced journal entry per transaction, two lines each, laid out like
 * the stand-alone Import Hub's export: line 1 the offset account, line 2 the
 * cash (or brokerage) account; the entry's journal, date, description and
 * reference sit on line 1 only. Money in debits cash and credits the offset;
 * money out the other way round. A transaction's own `account` (a rule's or
 * one picked on the line - 10/27 call item 01) replaces the offset account,
 * and its `vendorId` / `customerId` go on that line. Returns rows including
 * the header.
 */
export function buildIntacctRows(transactions, { journal, cashAccount, offsetAccount, location = '', department = '' }) {
  const partners = transactions.some((t) => t.vendorId || t.customerId);
  const rows = [partners ? [...INTACCT_JE_COLUMNS, ...PARTNER_COLUMNS] : INTACCT_JE_COLUMNS];
  transactions.forEach((t) => {
    const date = usDate(t.date);
    const description = (t.description || t.memo || 'Statement transaction').slice(0, 400);
    const memo = [t.description, t.memo].filter(Boolean).join(' - ').slice(0, 1000);
    const amt = Math.abs(t.amount);
    const cashIn = t.amount > 0;
    const line = (no, acct, debit, credit) => [
      '', no === 1 ? journal || '' : '', no === 1 ? date : '', '', no === 1 ? description : '', no === 1 ? t.reference || '' : '',
      String(no), acct, location, department, '', memo, money(debit), money(credit), location,
      ...(partners ? ['', '', '', '', '', '', '', '', no === 1 ? t.customerId || '' : '', no === 1 ? t.vendorId || '' : ''] : []),
    ];
    rows.push(line(1, t.account || offsetAccount, cashIn ? 0 : amt, cashIn ? amt : 0));
    rows.push(line(2, cashAccount, cashIn ? amt : 0, cashIn ? 0 : amt));
  });
  return rows;
}

// ── Rules (10/27 call item 01, ported from the stand-alone Import Hub) ──────
// A rule (routers/import_hub.py) names text the description holds - contains,
// equals or starts with, case and spacing ignored - and optionally the
// direction (in = money into the account) and the exact amount. The first
// active rule that matches, in priority order, classifies the line.

const squash = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Does `rule` match transaction `t` (description first, else the memo)? */
export function ruleMatches(rule, t) {
  if (!rule || rule.active === false) return false;
  const want = squash(rule.matchText);
  if (!want) return false;
  if (rule.direction === 'in' && !(t.amount > 0)) return false;
  if (rule.direction === 'out' && !(t.amount < 0)) return false;
  if (rule.amount !== null && rule.amount !== undefined && rule.amount !== '' && Math.abs(Math.abs(t.amount) - Math.abs(Number(rule.amount))) >= 0.005) return false;
  return [t.description, t.memo].some((field) => {
    const have = squash(field);
    if (!have) return false;
    if (rule.matchType === 'equals') return have === want;
    if (rule.matchType === 'starts_with') return have.startsWith(want);
    return have.includes(want);
  });
}

const RULE_FIELDS = ['account', 'accountName', 'vendorId', 'vendorName', 'customerId', 'customerName'];

/**
 * Transactions -> lines with what each posts to: `picks[i]` (set on the line
 * by hand) wins field by field over the first matching rule. `how` is
 * 'hand' | 'rule' | '' and `classified` says the line has an account of its
 * own - an unclassified line is flagged before download.
 */
export function classifyLines(transactions, rules = [], picks = {}) {
  const ordered = [...(rules || [])].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  return (transactions || []).map((t, i) => {
    const rule = ordered.find((r) => ruleMatches(r, t)) || null;
    const row = t.row ?? i;
    const pick = picks[row] || {};
    const line = { ...t, row, index: i, rule, how: '' };
    RULE_FIELDS.forEach((k) => { line[k] = (k in pick ? pick[k] : rule?.[k]) || ''; });
    if (Object.keys(pick).length) line.how = 'hand';
    else if (rule) line.how = 'rule';
    line.classified = !!line.account;
    return line;
  });
}

/** A line -> the rule it suggests: its description, its direction, its account / vendor / customer. */
export function ruleFromLine(line, { withAmount = false } = {}) {
  return {
    matchText: String(line.description || line.memo || '').trim().slice(0, 200), matchType: 'contains',
    direction: line.amount > 0 ? 'in' : 'out', amount: withAmount ? Math.abs(line.amount) : null,
    account: line.account || '', accountName: line.accountName || '', vendorId: line.vendorId || '', vendorName: line.vendorName || '',
    customerId: line.customerId || '', customerName: line.customerName || '', priority: 100, active: true, notes: '',
  };
}

const cell = (v) => {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** Rows -> CSV text, no byte-order mark (Intacct reads the first header name literally). */
export const toCsv = (rows) => rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
