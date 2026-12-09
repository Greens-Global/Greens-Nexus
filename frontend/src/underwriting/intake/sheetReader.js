// Reading a spreadsheet out of a package BY RULES (Neil, 12/09/2026) - no AI,
// no tokens, nothing leaves the browser. Three shapes are known:
//
//   a rent roll        one row per unit (Unit, Size, Rent, Status ...) -> the
//                      unit mix added up, occupancy, rentable square feet
//   a unit mix table   one row per unit type (Size, Units, Rate ...)
//   an operating       a line and its months or its total (a trailing twelve
//   statement          months) -> the seller's income and expense lines, the
//                      totals and the NOI as presented
//
// Every figure says where it came from (file > sheet, the row or the cell), so
// a person can check it. A sheet the rules do not recognize adds nothing -
// the rules never guess. `readSheets` is pure (rows in, a reading out);
// `readWorkbookFile` is the one place the workbook library is loaded.

const txt = (v) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());
const low = (v) => txt(v).toLowerCase();

/** A cell as a number: 1250, "$1,250.00", "(1,250)", "92.5%". null when it is not one. */
export function cellNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = txt(v);
  if (!/^\(?-?\s*\$?\s*-?[\d,]*\.?\d+\s*%?\)?$/.test(t)) return null;      // a date, a size ("10x10") or words are not a number
  const n = Number(t.replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? (/^\(|-/.test(t) ? -n : n) : null;
}

export function colName(i) {
  let n = i + 1; let s = '';
  while (n > 0) { s = String.fromCharCode(65 + ((n - 1) % 26)) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** "10x10", "10 x 20 CC", "5' x 10'" -> { w, l }. */
export function sizeOf(v) {
  const m = /(\d+(?:\.\d+)?)\s*(?:'|ft|feet)?\s*[x×*]\s*(\d+(?:\.\d+)?)/i.exec(txt(v));
  if (!m) return null;
  const w = Number(m[1]); const l = Number(m[2]);
  return w > 0 && l > 0 && w <= 100 && l <= 200 ? { w, l } : null;
}
const tidy = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));
const round2 = (n) => Math.round(n * 100) / 100;

const find = (cells, test, skip = () => false) => cells.findIndex((c, i) => c && test(c) && !skip(c, i));

// ── A rent roll ────────────────────────────────────────────────────────────

function rentRollHeader(cells) {
  const unit = find(cells, (c) => /^(unit|space|unit ?(#|no\.?|number|id|name)|space ?(#|no\.?|number))$/.test(c));
  if (unit < 0) return null;
  const size = find(cells, (c) => /size|dimension/.test(c));
  const width = find(cells, (c) => /^width$/.test(c));
  const length = find(cells, (c) => /^(length|depth)$/.test(c));
  const area = find(cells, (c) => /^(sq\.? ?ft\.?|sqft|sf|area|square (feet|footage))$/.test(c));
  const type = find(cells, (c) => /type|category|class|climate|description/.test(c), (c, i) => i === size || i === unit);
  const street = find(cells, (c) => /(standard|street|std|asking|market|web|board|scheduled|gross potential).*(rate|rent)|^(std|street) ?rate$/.test(c));
  const rent = find(cells, (c) => /(actual|current|tenant|in[- ]?place|monthly|contract|rental)?.*\b(rent|rate)\b/.test(c) && !/sq|sf|per ?foot|variance|increase|date|\/ ?ft/.test(c), (c, i) => i === street);
  const status = find(cells, (c) => /^(status|unit status|occupied|occupancy|rented|vacant)\??$/.test(c));
  const tenant = find(cells, (c) => /tenant|customer|lessee|occupant|renter/.test(c), (c, i) => i === unit);
  const sized = size >= 0 || (width >= 0 && length >= 0) || area >= 0;
  return sized && (rent >= 0 || street >= 0) ? { unit, size, width, length, area, type, street, rent, status, tenant } : null;
}

function readRentRoll(file, sheet, rows) {
  let at = -1; let h = null;
  for (let i = 0; i < Math.min(rows.length, 40) && !h; i += 1) { h = rentRollHeader(rows[i].map(low)); at = i; }
  if (!h) return null;
  const groups = new Map();
  let first = 0; let last = 0; let blanks = 0;
  for (let i = at + 1; i < rows.length && blanks < 4; i += 1) {
    const row = rows[i];
    const unit = txt(row[h.unit]);
    if (!unit) { blanks += 1; continue; }
    blanks = 0;
    if (/^(total|totals|grand total|subtotal|summary)/i.test(unit)) continue;
    let dims = h.size >= 0 ? sizeOf(row[h.size]) : null;
    if (!dims && h.width >= 0 && h.length >= 0) { const w = cellNumber(row[h.width]); const l = cellNumber(row[h.length]); if (w > 0 && l > 0) dims = { w, l }; }
    const area = h.area >= 0 ? cellNumber(row[h.area]) : null;
    const sf = dims ? dims.w * dims.l : area;
    if (!sf || sf <= 0) continue;
    const kind = h.type >= 0 ? txt(row[h.type]) : (h.size >= 0 ? txt(row[h.size]).replace(/(\d+(?:\.\d+)?)\s*(?:'|ft|feet)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(?:'|ft|feet)?(\s*[x×*]\s*\d+(?:\.\d+)?\s*(?:'|ft|feet)?)?/i, '').replace(/^[\s\-,/]+|[\s\-,/]+$/g, '') : '');
    const label = `${dims ? `${tidy(dims.w)}x${tidy(dims.l)}` : `${tidy(sf)} sq ft`}${kind && !sizeOf(kind) && kind.length <= 30 ? ` ${kind}` : ''}`;
    const rent = h.rent >= 0 ? cellNumber(row[h.rent]) : null;
    const street = h.street >= 0 ? cellNumber(row[h.street]) : null;
    const word = h.status >= 0 ? low(row[h.status]) : '';
    const occupied = word
      ? (/vac|avail|unrent|empty|^no?$|^0$/.test(word) ? false : /occ|rent|leas|tenant|^y(es)?$|^1$|^x$/.test(word))
      : (h.tenant >= 0 ? (txt(row[h.tenant]) !== '' && !/^vacant$/i.test(txt(row[h.tenant]))) : rent > 0);
    const g = groups.get(label) || { label, sf, count: 0, occupied: 0, rent: 0, rented: 0, street: 0, streets: 0 };
    g.count += 1;
    if (occupied) { g.occupied += 1; if (rent > 0) { g.rent += rent; g.rented += 1; } }
    if (street > 0) { g.street += street; g.streets += 1; }
    groups.set(label, g);
    if (!first) first = i + 1;
    last = i + 1;
  }
  const all = [...groups.values()];
  const total = all.reduce((s, g) => s + g.count, 0);
  if (total < 5) return null;
  const source = `${file} > ${sheet} rows ${first}-${last}`;
  const units = all.sort((a, b) => a.sf - b.sf || a.label.localeCompare(b.label)).map((g) => ({
    label: g.label, count: g.count, sf: g.sf, occupied: g.occupied, rate: g.rented ? round2(g.rent / g.rented) : null,
    streetRate: g.streets ? round2(g.street / g.streets) : null, source,
  }));
  const rented = all.reduce((s, g) => s + g.occupied, 0);
  const nrsf = all.reduce((s, g) => s + g.count * g.sf, 0);
  return {
    unitRank: 2, units,
    facts: [
      { key: 'unitCount', value: total, source, quote: `${total.toLocaleString('en-US')} units on the rent roll` },
      { key: 'nrsf', value: Math.round(nrsf), source, quote: 'Each unit\'s square feet added up' },
      { key: 'physicalOccPct', value: Math.round((rented / total) * 1000) / 10, source, quote: `${rented.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} units rented` },
    ],
  };
}

// ── A unit mix table ───────────────────────────────────────────────────────

function unitMixHeader(cells) {
  const count = find(cells, (c) => /^(#|no\.?|number|total|qty|quantity|count)?( of)? ?units?$|^(count|qty|quantity|# ?units|units ?#|total units|no\. of units)$/.test(c));
  if (count < 0) return null;
  const size = find(cells, (c) => /size|dimension|unit type|^type$|description|unit mix|^unit$/.test(c), (c, i) => i === count);
  if (size < 0) return null;
  const occupied = find(cells, (c) => /^(occupied|rented|leased)( units)?$|^# ?(occupied|rented)$|units (occupied|rented)/.test(c));
  const sf = find(cells, (c) => /^(unit )?(sq\.? ?ft\.?|sqft|sf)( ?\/ ?unit| per unit)?$|^sf\/unit$|^unit (sf|size sf)$/.test(c));
  const street = find(cells, (c) => /(standard|street|std|asking|market|web|board).*(rate|rent)/.test(c));
  const actual = find(cells, (c) => /(actual|current|in[- ]?place|avg\.?|average|achieved).*(rate|rent)/.test(c), (c, i) => i === street);
  const rate = find(cells, (c) => /^(monthly )?(rate|rent|price)$/.test(c), (c, i) => i === street || i === actual);
  return { count, size, occupied, sf, street, actual, rate };
}

function readUnitMix(file, sheet, rows) {
  for (let at = 0; at < Math.min(rows.length, 40); at += 1) {
    const h = unitMixHeader(rows[at].map(low));
    if (!h) continue;
    const units = []; let first = 0; let last = 0; let blanks = 0;
    for (let i = at + 1; i < rows.length && blanks < 3; i += 1) {
      const row = rows[i];
      const label = txt(row[h.size]);
      const count = cellNumber(row[h.count]);
      if (!label && count === null) { blanks += 1; continue; }
      blanks = 0;
      if (!label || /^(total|totals|grand total|subtotal|average|avg)/i.test(label) || !(count > 0) || !Number.isInteger(count)) continue;
      const dims = sizeOf(label);
      const sf = h.sf >= 0 ? cellNumber(row[h.sf]) : (dims ? dims.w * dims.l : null);
      const occupied = h.occupied >= 0 ? cellNumber(row[h.occupied]) : null;
      const pick = (c) => (c >= 0 ? cellNumber(row[c]) : null);
      units.push({
        label: label.slice(0, 60), count, sf: sf > 0 ? sf : null, occupied: occupied !== null && occupied >= 0 && occupied <= count ? Math.round(occupied) : null,
        rate: pick(h.actual), streetRate: pick(h.street) ?? pick(h.rate), source: `${file} > ${sheet} row ${i + 1}`,
      });
      if (!first) first = i + 1;
      last = i + 1;
    }
    if (units.length >= 2) {
      const source = `${file} > ${sheet} rows ${first}-${last}`;
      const total = units.reduce((s, u) => s + u.count, 0);
      const facts = [{ key: 'unitCount', value: total, source, quote: `${total.toLocaleString('en-US')} units in the unit mix` }];
      if (units.every((u) => u.occupied !== null)) {
        const rented = units.reduce((s, u) => s + u.occupied, 0);
        facts.push({ key: 'physicalOccPct', value: Math.round((rented / total) * 1000) / 10, source, quote: `${rented.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} units rented` });
      }
      return { unitRank: 1, units, facts };
    }
  }
  return null;
}

// ── An operating statement (a trailing twelve months) ─────────────────────────

const TOTAL_INCOME = /^(total|net) (operating |rental |gross )?(income|revenue|revenues|collections|receipts)$|^effective gross income$|^egi$|^total income and other$/;
const TOTAL_EXPENSE = /^total (operating )?(expense|expenses|opex|costs)$|^total operating expenses? .*$/;
const NOI = /^net operating income|^noi\b|^net income from operations$/;
const SUBTOTAL = /^(total|subtotal|sub-total|net)\b/;
const TAXES = /(property|real estate|re) tax/;

/** The line's amount: the Total column when the sheet has one, else its months added up. */
function amountOf(row, labelAt, totalCol) {
  if (totalCol >= 0) return { amount: cellNumber(row[totalCol]), col: totalCol };
  const nums = [];
  row.forEach((c, i) => { if (i > labelAt) { const n = cellNumber(c); if (n !== null) nums.push({ n, i }); } });
  if (!nums.length) return { amount: null, col: -1 };
  if (nums.length >= 13) {
    const twelve = nums.slice(0, 12).reduce((s, x) => s + x.n, 0);
    const next = nums[12];
    if (Math.abs(next.n - twelve) <= Math.max(1, Math.abs(twelve) * 0.01)) return { amount: next.n, col: next.i };
    return { amount: twelve, col: -1 };
  }
  if (nums.length === 12) return { amount: nums.reduce((s, x) => s + x.n, 0), col: -1 };
  return { amount: nums[nums.length - 1].n, col: nums[nums.length - 1].i };
}

function readStatement(file, sheet, rows) {
  const labels = rows.map((r) => { const at = r.findIndex((c) => txt(c) && cellNumber(c) === null); return { at, text: at >= 0 ? low(r[at]).replace(/[:*]+$/, '').trim() : '' }; });
  if (!labels.some((l) => NOI.test(l.text)) && !(labels.some((l) => TOTAL_INCOME.test(l.text)) && labels.some((l) => TOTAL_EXPENSE.test(l.text)))) return null;
  let totalCol = -1;
  for (let i = 0; i < Math.min(rows.length, 20) && totalCol < 0; i += 1) {
    totalCol = rows[i].findIndex((c) => /^(total|totals|t-?12|ttm|trailing( 12| twelve)?( months)?|annual|12[- ]month total|ytd|year to date)$/.test(low(c)));
  }
  const out = { facts: [], income: [], expenses: [] };
  const where = (i, col) => `${file} > ${sheet} ${col >= 0 ? `${colName(col)}${i + 1}` : `row ${i + 1}`}`;
  const fact = (key, amount, i, col, label) => { if (!out.facts.some((f) => f.key === key)) out.facts.push({ key, value: round2(amount), source: where(i, col), quote: `${label}: ${Math.round(amount).toLocaleString('en-US')}` }); };
  let section = 'income';
  for (let i = 0; i < rows.length; i += 1) {
    const { at, text } = labels[i];
    if (at < 0 || !text) continue;
    const { amount, col } = amountOf(rows[i], at, totalCol);
    const label = txt(rows[i][at]).replace(/[:*]+$/, '').trim();
    if (amount === null) {
      if (/^(operating )?expenses?$|^operating costs$/.test(text)) section = 'expenses';
      else if (/^(income|revenue|revenues|operating income|rental income)$/.test(text)) section = 'income';
      continue;
    }
    if (NOI.test(text)) { fact('brokerNoi', amount, i, col, label); break; }           // below the line is not the property's operations
    if (TOTAL_INCOME.test(text)) { fact('t12Revenue', amount, i, col, label); section = 'expenses'; continue; }
    if (TOTAL_EXPENSE.test(text)) { fact('t12Expenses', amount, i, col, label); section = 'below'; continue; }
    if (SUBTOTAL.test(text) || section === 'below') continue;
    if (/^(month|period|date|year|account|description)\b/.test(text)) continue;
    out[section].push({ label: label.slice(0, 120), amount: round2(amount), source: where(i, col) });
    if (section === 'expenses' && TAXES.test(text)) fact('currentTax', amount, i, col, label);
  }
  return out.facts.length || out.income.length + out.expenses.length >= 4 ? out : null;
}

// ── A whole workbook ───────────────────────────────────────────────────────

/** `sheets`: [{ name, rows: [[cell, ...], ...] }]. Returns what the rules found, or null when they found nothing. */
export function readSheets(fileName, sheets) {
  const parts = [];
  for (const s of sheets || []) {
    const rows = (s.rows || []).map((r) => (Array.isArray(r) ? r : []));
    const got = readRentRoll(fileName, s.name, rows) || readUnitMix(fileName, s.name, rows);
    if (got) parts.push(got);
    const statement = readStatement(fileName, s.name, rows);
    if (statement) parts.push(statement);
  }
  return parts.length ? parts : null;
}

const SHEETS_MAX = 12;
const ROWS_MAX = 8000;

/** A spreadsheet file (xlsx, xls, csv) as the readings its sheets hold. The workbook library loads only here. */
export async function readWorkbookFile(file, name = file.name) {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const sheets = wb.SheetNames.slice(0, SHEETS_MAX).map((title) => {
    const ws = wb.Sheets[title];
    if (!ws?.['!ref']) return { name: title, rows: [] };
    // From A1, so a row's number and a cell's letter are the ones a person sees in the file.
    const range = XLSX.utils.decode_range(ws['!ref']);
    range.s = { r: 0, c: 0 };
    range.e.r = Math.min(range.e.r, ROWS_MAX);
    return { name: title, rows: XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true, range }) };
  });
  return readSheets(name, sheets);
}

export const isSheetFile = (name) => /\.(xlsx|xlsm|xls|csv|tsv)$/i.test(name || '');
