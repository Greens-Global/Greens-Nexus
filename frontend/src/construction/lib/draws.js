// Draws on a job's budget, on the screen (Neil, 11/28/2026 - the development
// money plan). The figures and the rules are the server's
// (backend/construction_draws.py); this file only says them.
import { formatDate } from '../../lib/datetime';
import { usd } from './money';

export const DRAW_STATUS = { draft: 'Draft', submitted: 'Submitted', funded: 'Funded', void: 'Void' };

/** "$42,000.00 drawn of a $75,000.00 budget - $41,000.00 funded - $33,000.00 left to draw."
 *  A draw funded short counts what was funded (the server's `drawn`); what was asked for
 *  and has not been funded is said too (`unfunded`, 12/29/2026). */
export function drawnWords(d) {
  if (!d?.budget) return '';
  const parts = [`${usd(d.drawn)} drawn of a ${usd(d.budget)} budget`];
  if (d.funded) parts.push(`${usd(d.funded)} funded`);
  if (d.unfunded > 0) parts.push(`${usd(d.unfunded)} asked for and not funded`);
  parts.push(d.left < 0 ? `${usd(-d.left)} drawn past the budget` : `${usd(d.left)} left to draw`);
  return `${parts.join(' - ')}.`;
}

/** One draw in a sentence: "Submitted 11/02/2026" / "Funded $41,000.00 on 11/05/2026" / "Draft". */
export function drawState(d) {
  if (d.status === 'funded') return `Funded ${usd(d.fundedAmount ?? d.amount)}${d.fundedOn ? ` on ${formatDate(d.fundedOn, d.fundedOn)}` : ''}${d.shortfall > 0 ? `, ${usd(d.shortfall)} short of what was asked` : ''}`;
  if (d.status === 'submitted') return `Submitted${d.submittedAt ? ` ${formatDate(d.submittedAt)}` : ''}`;
  return DRAW_STATUS[d.status] || 'Draft';
}

/** The draw as rows for a spreadsheet: a heading row, one per line, the total. */
export function drawCsvRows(d) {
  const n = (v) => (v == null ? '' : Number(v).toFixed(2));
  return [
    ['Cost Code', 'Line', 'Budget', 'Previously Drawn', 'This Draw', 'Drawn to Date', 'Left to Draw'],
    ...(d.rows || []).map((r) => [r.code, r.label, n(r.budget), n(r.previous), n(r.amount), n(r.toDate), n(r.left)]),
    ['', 'Total', n(d.totals?.budget), n(d.totals?.previous), n(d.totals?.amount), n(d.totals?.toDate), n(d.totals?.left)],
  ];
}

/** [{lineId, amount}] for the lines whose typed amount differs from the draw's. */
export function changedLines(rows, typed) {
  const out = [];
  for (const r of rows || []) {
    const t = typed[r.lineId];
    if (t == null || t === '') continue;
    const v = Math.round(Number(t) * 100) / 100;
    if (Number.isFinite(v) && v !== r.amount) out.push({ lineId: r.lineId, amount: v });
  }
  return out;
}
