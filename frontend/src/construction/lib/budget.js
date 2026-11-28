// A job's budget lines on the screen (Neil, 11/28/2026 - the development money
// plan). The figures are the server's (backend/construction_budget.py): this
// file reads a pasted budget and says a line's state in words.
import { parseAmountInput } from '../../components/accounting/Amount';
import { usd } from './money';

const CODE = /^[A-Za-z0-9][A-Za-z0-9 _.\-/]{0,59}$/;
export const MAX_PASTE = 200;

const cells = (line) => (line.includes('\t') ? line.split('\t') : line.split(/\s*[,;]\s*(?=(?:[^"]*"[^"]*")*[^"]*$)/)).map((c) => c.trim().replace(/^"|"$/g, '').trim());

/**
 * A budget pasted from a spreadsheet, one line per row, tabs or commas
 * between the cells: "Cost Code, Name, Amount" or "Name, Amount". The amount
 * is the LAST cell (so "1,200" pasted from Excel arrives as its own tab cell;
 * with commas, write 1200). A heading row is skipped. Answers
 * { rows: [{cost_code, label, amount}], errors: ['Line 3: ...'], total }.
 */
export function parseBudgetPaste(text) {
  const rows = [];
  const errors = [];
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  lines.forEach((line, i) => {
    const n = i + 1;
    const c = cells(line).filter((x, j, all) => x !== '' || j < all.length - 1);
    if (c.length < 2) { errors.push(`Line ${n}: give a name and an amount.`); return; }
    const amount = parseAmountInput(c[c.length - 1].replace(/^\$/, ''));
    if (amount == null || Number.isNaN(amount)) {
      // The first row may be the sheet's headings.
      if (i === 0 && /amount|budget|total/i.test(c[c.length - 1])) return;
      errors.push(`Line ${n}: "${c[c.length - 1]}" is not an amount.`);
      return;
    }
    if (amount < 0) { errors.push(`Line ${n}: the amount cannot be negative.`); return; }
    const code = c.length >= 3 ? c[0] : '';
    const label = (c.length >= 3 ? c.slice(1, -1).join(', ') : c[0]) || code;
    if (code && !CODE.test(code)) { errors.push(`Line ${n}: "${code}" is not a cost code.`); return; }
    if (!label) { errors.push(`Line ${n}: give the line a name.`); return; }
    if (code && seen.has(code)) { errors.push(`Line ${n}: cost code ${code} is in the list twice.`); return; }
    if (code) seen.add(code);
    rows.push({ cost_code: code, label: label.slice(0, 120), amount: Math.round(amount * 100) / 100 });
  });
  if (rows.length > MAX_PASTE) errors.push(`A job keeps ${MAX_PASTE} budget lines at most.`);
  return { rows, errors, total: Math.round(rows.reduce((a, r) => a + r.amount, 0) * 100) / 100 };
}

/** "Over by $2,000.00" for a line its actual or its commitments run past - '' when inside. */
export const overWords = (row) => (row?.over > 0 ? `Over by ${usd(row.over)}` : '');

/** What ran past the line, for the title: actual, the commitments, or both. */
export function overWhy(row) {
  if (!(row?.over > 0)) return '';
  const act = (row.actual || 0) > row.amount;
  const com = (row.committed || 0) > row.amount;
  return act && com ? 'Worked out: both actual and the commitments run past this line.'
    : act ? 'Worked out: actual to date runs past this line.' : 'Worked out: the commitments coded here run past this line.';
}
