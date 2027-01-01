import { fmtMDY, mEnd, mShort, mStart, shiftKey } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { icState } from '../../../accounting/dashboard/model/capital';

// How the Close tab's figures are worked out (Neil, 12/10/2026: "It's critical
// we can drill down everything and see how these numbers are calculated"): a
// reconciliation's Current Balance, Reconciled Balance and Difference, an
// intercompany pair, and a flux row's percent. The explanation shape of
// cashExplanations.js, drawn by CashExplain.jsx. Pure, so the tests hold each
// one to its figure.

const explain = (build) => ({ kind: 'explain', build });
const fmt = (ctx, v) => (ctx.m ? ctx.m(v, { report: true }) : String(v));
const sumOf = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
const hasDiff = (r) => Math.abs(Number(r.diff) || 0) >= 0.005;

// ------------------------------------------------------------ reconciliations

/**
 * What a reconciliation row's Current Balance opens: the ledger lines of its GL
 * account from the start through the month end (the balance is every line, not
 * the month's), in its entity - or, for a loan or a holding whose figure is not
 * the ledger's, how it is kept. Null when there is nothing behind it.
 */
export function reconBookOpen(ctx, row) {
  const to = mEnd(ctx.period);
  const entities = row.entityCode ? [row.entityCode] : ctx.scopeEntities || [];
  if (row.liability || row.key?.startsWith('loan:')) return explain(() => reconLoanBookExplain(ctx, row));
  if (!row.gl) {
    if (row.key?.startsWith('holding:')) return { kind: 'go', sub: 'investments', label: 'Financing > Investments' };
    return null;
  }
  return { kind: 'lines', title: `${row.gl} ${row.name}`, gls: [row.gl], from: '', to, entities, figure: row.book };
}

/** A reconciliation row's Current Balance as an explanation (whatever is behind it). */
export function reconBookExplain(ctx, row) {
  const open = reconBookOpen(ctx, row);
  if (open?.kind === 'explain') return open.build();
  return {
    key: `recon-book:${row.key}`, title: `Current Balance - ${row.name}`, caption: `At ${fmtMDY(mEnd(ctx.period))}`,
    lead: open?.kind === 'lines' ? `Every line posted to GL ${row.gl} from the start through the month end, debits less credits.`
      : open?.kind === 'go' ? 'The market value of the holdings in this account, kept under Financing > Investments (no GL account is set on them).'
        : 'This account has no GL account, so there are no ledger lines behind its balance.',
    sections: [{ rows: [{ key: 'book', label: open?.kind === 'lines' ? `GL ${row.gl} through ${fmtMDY(mEnd(ctx.period))}` : 'Balance', amount: row.book, open }] }],
    result: { label: 'Current balance', amount: row.book }, notes: [],
  };
}

/** A loan's Current Balance is the balance kept on the loan, shown as the negative a liability is on the books. */
export function reconLoanBookExplain(ctx, row) {
  return {
    key: `recon-book:${row.key}`, title: `Current Balance - ${row.name}`, caption: `At ${fmtMDY(mEnd(ctx.period))}`,
    lead: 'The principal kept on the loan under Financing > Loans, shown as the negative a liability is on the books (debits less credits).',
    sections: [{ rows: [{ key: 'kept', label: 'Balance owed on the loan', amount: row.book, open: { kind: 'go', sub: 'loans', label: 'Financing > Loans' } }] }],
    result: { label: 'Current balance', amount: row.book },
    notes: [row.gl ? `The loan's GL account is ${row.gl}: its ledger lines are in the account's panel and in Reports.` : 'The loan has no GL account set, so there are no ledger lines to show.'],
  };
}

/** Where a reconciliation row's statement (reconciled) balance comes from, in words. */
function stmtSource(row) {
  if (row.source === 'intacct') return `The statement balance Intacct's last reconciliation (${row.intacctRef || 'its bank record'}) closed on`;
  if (row.source === 'nexus') return `The statement's ending balance typed when the month was reconciled in Nexus${row.nexus?.reconciledBy ? ` by ${row.nexus.reconciledBy}` : ''}, shown as the negative owed`;
  if (row.source === 'mark' || row.mark) return `The statement balance recorded when the account was marked reconciled in Nexus${row.mark?.marked_by ? ` by ${row.mark.marked_by}` : ''}`;
  if (row.key?.startsWith('bank:')) return 'The ending balance on the bank reconciliation';
  if (row.key?.startsWith('holding:')) return 'The holdings\' market value, kept under Financing > Investments';
  if (row.key?.startsWith('loan:')) return 'The balance kept on the loan under Financing > Loans';
  return 'The statement balance';
}

export function reconStmtExplain(ctx, row) {
  const card = row.type === 'Credit Card';
  return {
    key: `recon-stmt:${row.key}`, title: `Reconciled Balance - ${row.name}`, caption: row.thru ? `Reconciled through ${fmtMDY(row.thru)}` : '',
    lead: 'The balance on the statement the account was last reconciled to. It is not posted, so it has no ledger lines of its own.',
    sections: [{ rows: [{ key: 'stmt', label: stmtSource(row), amount: row.stmt,
      open: row.key?.startsWith('loan:') ? { kind: 'go', sub: 'loans', label: 'Financing > Loans' } : row.key?.startsWith('holding:') ? { kind: 'go', sub: 'investments', label: 'Financing > Investments' } : null }] }],
    result: { label: 'Reconciled balance', amount: row.stmt },
    notes: [card ? 'A card statement shows what is owed; it is shown here as the negative it is on the books, so it compares with the ledger.' : ''].filter(Boolean),
  };
}

/** Difference: the current balance less the reconciled balance - or the difference the reconciliation itself recorded. */
export function reconDiffExplain(ctx, row) {
  const book = { key: 'book', label: 'Current balance', amount: row.book, open: reconBookOpen(ctx, row) };
  const stmt = { key: 'stmt', label: 'Less reconciled balance', amount: -row.stmt, open: explain(() => reconStmtExplain(ctx, row)) };
  const base = { key: `recon-diff:${row.key}`, title: `Difference - ${row.name}`, caption: `At ${fmtMDY(mEnd(ctx.period))}` };
  if (Math.abs(row.diff - (row.book - row.stmt)) < 0.01) {
    return {
      ...base,
      lead: 'The current balance on the books less the balance the statement was reconciled to.',
      sections: [{ rows: [book, stmt] }],
      result: { label: 'Difference', amount: row.diff },
      notes: [row.source === 'intacct' ? 'For an account Intacct reconciles this is outstanding items - checks and deposits on the books that the statement has not shown yet - not a reason to call the account off.' : ''].filter(Boolean),
    };
  }
  // A loan reconciled in Nexus, or a bank reconciliation record, keeps the
  // difference it found on the statement date; the month-end figures are for reference.
  return {
    ...base,
    lead: 'The difference the reconciliation recorded: the statement against the ledger on the statement date, which need not be the month end.',
    sections: [
      { key: 'rec', rows: [{ key: 'rec', label: row.source === 'nexus' ? 'Statement owed less the ledger owed, on the statement date' : 'Difference on the reconciliation', amount: row.diff }] },
      { key: 'ref', title: 'For Reference, at the Month End', rows: [{ ...book, label: 'Current balance' }, { ...stmt, label: 'Reconciled balance', amount: row.stmt }] },
    ],
    result: { label: 'Difference', amount: row.diff }, notes: [],
  };
}

export const reconHasDiff = hasDiff;

// ------------------------------------------------------------- intercompany

/** An intercompany pair: what each side's books say, and the gap between them. */
export function icExplain(ctx, r, nameOf) {
  const from = nameOf(r.from_code);
  const to = nameOf(r.to_code);
  const lines = (code, accounts, figure, title) => (accounts?.length
    ? { kind: 'lines', title, gls: accounts.map((a) => a.account_no), from: '', to: mEnd(ctx.period), entities: [code], book: 'accrual', figure } : null);
  const rows = [
    { key: 'from', label: `Due from ${to}, on ${from}'s books`, amount: r.due_from, open: lines(r.from_code, r.from_lines, r.due_from, `${to}, on ${from}'s books`) },
    { key: 'to', label: `Less due to ${from}, on ${to}'s books`, amount: -r.due_to, open: lines(r.to_code, r.to_lines, -r.due_to, `${from}, on ${to}'s books`) },
  ];
  return {
    key: `ic:${r.id}`, title: `Intercompany - ${from} to ${to}`, caption: icState(r),
    lead: 'Both sides of the balance as posted in the ledger. The pair is matched when the two agree; anything left is the difference to settle before consolidation.',
    sections: [{ rows }],
    result: { label: r.matched ? 'Difference (matched)' : 'Difference', amount: sumOf(rows) },
    notes: [],
  };
}

// --------------------------------------------------------------------- flux

/** A balance sheet row shows liabilities and equity positive; the ledger's sign is debit less credit. */
const ledgerSign = (r) => (r.section === 'asset' ? 1 : -1);

/** A flux row's percent: the change over the prior month-end balance (its size, whatever its sign). */
export function fluxPctExplain(ctx, r) {
  const pk = shiftKey(ctx.period, 1);
  const label = `${r.gl ? `${r.gl} ` : ''}${r.name || ''}`.trim();
  const ents = ctx.scopeEntities || [];
  const lines = (from, to, v, title) => ({ kind: 'lines', title, gls: [r.gl], from, to, entities: ents, figure: v * ledgerSign(r) });
  const rows = [
    { key: 'now', label: `Balance at ${fmtMDY(mEnd(ctx.period))}`, amount: r.balance, open: lines('', mEnd(ctx.period), r.balance, label) },
    { key: 'prior', label: `Less balance at ${fmtMDY(mEnd(pk))}`, amount: -r.prior, open: lines('', mEnd(pk), r.prior, label) },
  ];
  return {
    key: `flux-pct:${r.id}`, title: `Change - ${label}`, caption: `${mShort(pk)} to ${mShort(ctx.period)}`,
    lead: 'The month-end balance less the month before, and that change as a share of the month before.',
    sections: [
      { key: 'bal', rows, total: { label: 'Change', amount: r.change } },
      { key: 'month', title: 'Posted This Month', rows: [{ key: 'month', label: `Every line posted in ${mShort(ctx.period)}`, amount: r.change, open: lines(mStart(ctx.period), mEnd(ctx.period), r.change, `${label} - ${mShort(ctx.period)}`) }] },
    ],
    result: { label: 'Change, percent', text: r.prior ? pctTxt(r.changePct, 0) : 'New' },
    notes: [
      r.prior ? `${fmt(ctx, r.change)} ÷ ${fmt(ctx, Math.abs(r.prior))} = ${pctTxt(r.changePct, 1)}.` : 'Nothing was on the account the month before, so there is no percent.',
      'Liabilities and equity are shown positive, as on the Balance Sheet.',
    ],
  };
}
