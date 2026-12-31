import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, ExternalLink, FileText, FolderOpen, FolderPlus } from 'lucide-react';
import { api } from '../../api';
import Amount from './Amount';
import { SkeletonBlocks } from '../AsyncState';
import { formatDate } from '../../lib/datetime';
import { folderName } from './LoanDialogs';
import FolderPickModal from '../../egnyte/EgnyteFolderPick';
import { WarnMark } from './warnMark';
import { ColumnResizer } from './reportControls';
import { useColumnWidths } from './tableHooks';
import { headStyle } from './columnStyles';
import { expectedBalanceAt, addMonths } from './loanMath';

// Accounting -> Loans & Financing: what was paid on one loan, inside its
// window (Charmi and Neil, 10/03-10/04; round of 12/31/2026).
//   - LAST 12 PAYMENTS, newest first, whatever period the list is on (Neil,
//     12/31/2026: "it should show the last 12 payments by default not just 1"),
//     each entry number opening the whole entry, with the balance after it and,
//     when the lender's schedule was read, what the schedule says is owed then.
//   - PAYMENT HISTORY, closed until asked for: everything before those twelve,
//     back to the first line on the account, and the entries that are not a
//     payment (the funding, a correction).
//   - How the loan is read from the ledger, one line at the foot - a warning
//     only when it needs a look - and its two Egnyte folders (LoanFolders).
//
// Oct 7 (Charmi): when the loan's interest account is shared with other loans
// (by balance), the Interest of each entry is this loan's share.

const num = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const muted = { color: 'var(--text-muted)' };
// Section titles in Title Case at the title size - no uppercase eyebrows (11/19/2026 Loans clean-up).
const head = { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' };
export const INTEREST_SOURCE = {
  wired: 'wired on this loan',
  matched: 'matched by the account titles',
  shared: 'the entity\'s interest accounts no loan matched, shared by balance',
  vendor: 'the lender\'s vendor lines only',
  none: 'no interest account found',
};

// Oct 22 (Charmi): a loan wired to its lender's vendor id counts only that
// vendor's lines - here too, so the entries add up to the row's figures.

/** The lines of the principal and interest accounts as one row per entry, newest first.
 *  `owedAtEnd` (optional): the balance owed at the window's end, for the balance after each entry.
 *  `vendorId` (optional): only the lines of that vendor count as paid (the balance still walks every line).
 *  `notVendors`: the interest lines of these vendors are another loan's (a shared account; each dollar once). */
export function paymentRows(history, { given = false, owedAtEnd = null, interestShare = 1, vendorId = '', notVendors = [] } = {}) {
  const by = new Map();
  const key = (l) => l.entryId || l.entryNo || `${l.date}|${l.description}`;
  const take = (l) => {
    const k = key(l);
    if (!by.has(k)) by.set(k, { key: k, date: l.date, entryId: l.entryId, entryNo: l.entryNo, description: l.description || l.memo || '', principal: 0, draw: 0, interest: 0, lines: 0 });
    const r = by.get(k);
    r.lines += 1;
    if (!r.description && (l.description || l.memo)) r.description = l.description || l.memo;
    if (l.date > r.date) r.date = l.date;
    return r;
  };
  const theirs = (l) => !vendorId || l.vendorId === vendorId;
  (history?.principal?.lines || []).forEach((l) => {
    const r = take(l);
    if (theirs(l)) r.mine = true;
    if (theirs(l)) r.principal += given ? l.credit : l.debit;
    else r.other = (r.other || 0) + (given ? l.credit - l.debit : l.debit - l.credit);
    r.draw += theirs(l) ? (given ? l.debit : l.credit) : 0;
  });
  (history?.interest || []).forEach((acct) => (acct.lines || []).filter((l) => theirs(l) && !notVendors.includes(l.vendorId)).forEach((l) => {
    const r = take(l);
    r.mine = true;
    r.interest += (given ? l.credit - l.debit : l.debit - l.credit) * interestShare;
  }));
  if (interestShare !== 1) by.forEach((r) => { r.interest = Math.round(r.interest * 100) / 100; });
  const rows = [...by.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : String(b.entryNo).localeCompare(String(a.entryNo), 'en-US', { numeric: true })));
  if (owedAtEnd != null && !history?.principal?.truncated) {
    let owed = owedAtEnd;
    rows.forEach((r) => { r.balanceAfter = Math.round(owed * 100) / 100; owed += r.principal - r.draw + (r.other || 0); });
  }
  return vendorId ? rows.filter((r) => r.mine) : rows;
}

/** A payment: principal or interest went to the lender. The funding, a draw or a correction is not one. */
export const isPayment = (r) => Math.abs(r.principal) > 0.005 || Math.abs(r.interest) > 0.005;
export const LAST_PAYMENTS = 12;
/** The newest twelve payments, and everything else (older ones, and what is not a payment). */
export function splitPayments(rows, n = LAST_PAYMENTS) {
  const last = rows.filter(isPayment).slice(0, n);
  const keys = new Set(last.map((r) => r.key));
  return { last, rest: rows.filter((r) => !keys.has(r.key)) };
}

// Every figure in full; what is left of the row is the description's. A width set by hand wins.
const WIDTH = { Date: 100, Entry: 92, Principal: 112, Interest: 112, 'Interest (Share)': 130, 'Total Payment': 118, Draws: 112, Added: 118, 'Balance After': 126, 'Lender\'s Schedule': 136 };

/** `added`: the heading for money added to the balance - "Draws" on a line of credit - or '' for no such column.
 *  `schedule`: the lender's payments, for what they say is owed after each. `onTotal(key, rows)` opens the lines behind a total. */
function PaymentsTable({ rows, label, showBalance, added = '', schedule = null, shareNote = '', onOpenEntry, onTotal = null }) {
  const cw = useColumnWidths('loan-payments', {}, { min: 50 });
  const total = rows.reduce((t, r) => ({ principal: t.principal + r.principal, interest: t.interest + r.interest, draw: t.draw + r.draw }), { principal: 0, interest: 0, draw: 0 });
  const heads = ['Date', 'Entry', 'Description', 'Principal', shareNote ? 'Interest (Share)' : 'Interest', 'Total Payment', ...(added ? [added] : []), ...(showBalance ? ['Balance After'] : []), ...(schedule ? ['Lender\'s Schedule'] : [])];
  const sum = (key, value) => (onTotal && Math.abs(value) > 0.005
    ? <button type="button" className="acct-drill" aria-label={`Ledger lines behind the total ${key}`} onClick={() => onTotal(key, rows)}><Amount value={value} zero="dash" /></button> : <Amount value={value} zero="dash" />);
  return (
    <div style={{ overflowX: 'auto' }}>
      <table aria-label={label} className="acct-lines" style={{ width: '100%', minWidth: 760, borderCollapse: 'collapse', fontSize: 13, '--acct-row-py': '5px' }}>
        <thead>
          <tr>
            {heads.map((h, i) => (
              <th key={h} aria-label={h} title={h.startsWith('Interest') && shareNote ? shareNote : h === 'Lender\'s Schedule' ? 'What the lender\'s schedule says is owed after that month\'s payment' : undefined} style={headStyle(cw.width(h), { padding: '6px 10px', textAlign: i >= 3 ? 'right' : 'left', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap', ...(cw.width(h) ? null : { width: WIDTH[h] }) })}>{h}<ColumnResizer {...cw.resizer(h, h)} /></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const said = schedule && isPayment(r) ? expectedBalanceAt(schedule, r.date.slice(0, 7)) : null;
            const off = said && r.balanceAfter != null ? Math.round((r.balanceAfter - said.balance) * 100) / 100 : 0;
            return (
              <tr key={r.key}>
                <td>{formatDate(r.date)}</td>
                <td>{r.entryId ? <button type="button" className="acct-drill" onClick={() => onOpenEntry(r)} title="Open the whole entry">{r.entryNo || 'Entry'}</button> : (r.entryNo || '-')}</td>
                <td style={{ whiteSpace: 'normal' }} title={r.description}>{r.description || <span style={muted}>-</span>}</td>
                <td style={num}><Amount value={r.principal} zero="dash" /></td>
                <td style={num}><Amount value={r.interest} zero="dash" /></td>
                <td style={num}><Amount value={r.principal + r.interest} zero="dash" /></td>
                {added && <td style={num}><Amount value={r.draw} zero="dash" /></td>}
                {showBalance && <td style={num}><Amount value={r.balanceAfter ?? 0} /></td>}
                {schedule && <td style={num}>{!said ? <span style={muted}>-</span> : <>
                  <Amount value={said.balance} />
                  {showBalance && Math.abs(off) >= 1 && <span style={{ display: 'block', fontSize: 12, color: 'var(--warn-fg)' }}>ledger <Amount value={Math.abs(off)} /> {off > 0 ? 'higher' : 'lower'}</span>}
                </>}</td>}
              </tr>
            );
          })}
          <tr className="acct-grand">
            <td colSpan={3}>Total ({rows.length} {rows.length === 1 ? 'entry' : 'entries'})</td>
            <td style={num}>{sum('principal', total.principal)}</td>
            <td style={num}>{sum('interest', total.interest)}</td>
            <td style={num}>{sum('ds', total.principal + total.interest)}</td>
            {added && <td style={num}><Amount value={total.draw} zero="dash" /></td>}
            {showBalance && <td />}
            {schedule && <td />}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function useHistory(loan, from, to, enabled, turn) {
  const [state, setState] = useState({ key: null, data: null, error: '' });
  const key = JSON.stringify([loan.id, from || '', to, loan.glAccount || '', loan.interestAccount || '', enabled, turn]);   // another account, or a Refresh, is another read
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    api.getLoanHistory(loan.id, { from, to, interest: loan.interestAccount || '' })
      .then((d) => { if (alive) setState({ key, data: d, error: '' }); })
      .catch((e) => { if (alive) setState({ key, data: null, error: e?.message || 'Could not read the ledger lines.' }); });
    return () => { alive = false; };
  }, [key, enabled, loan.id, from, to, loan.interestAccount]);
  return state.key === key ? state : { data: null, error: '' };
}

/**
 * The loan's two Egnyte folders, in plain sight at the top of its sheet (Neil,
 * 12/11/2026: "I like the folder to be easily seen"). A folder not picked yet
 * offers Browse to an editor (Charmi, 10/07) - the same Files picker and the
 * same save as Edit Loan.
 */
export function LoanFolders({ loan, canEdit = false, onSaved = null }) {
  const [picking, setPicking] = useState(null);       // 'docs' | 'statements'
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState('');
  const saveFolder = (which, path) => {
    setPicking(null);
    setFolderBusy(true);
    setFolderError('');
    (api.updateLoanSlow ? api.updateLoanSlow(loan.id, which === 'docs' ? { docsPath: path } : { statementsPath: path })
      : api.updateLoan(loan.id, '', which === 'docs' ? { docsPath: path } : { statementsPath: path }))
      .then((d) => onSaved?.(d))
      .catch((e) => setFolderError(e?.message || 'Could not save the folder.'))
      .finally(() => setFolderBusy(false));
  };
  // Each folder is one button (Neil, 12/30/2026: "make that a nice looking button
  // and icon"): its icon and its name, the folder's own name in the tooltip. One
  // not picked yet is a quiet dashed button that picks it.
  const button = { display: 'inline-flex', alignItems: 'center', gap: 8, height: 34, padding: '0 14px', fontSize: 13, fontWeight: 600, textDecoration: 'none', whiteSpace: 'nowrap' };
  const one = (which, label, Icon, path, url) => (url
    ? <a className="secondary-btn" href={url} target="_blank" rel="noreferrer" title={`Open ${folderName(path) || 'the folder'} in Egnyte`} style={button}><Icon size={16} color="var(--wk-brand, #2b45e1)" aria-hidden="true" /> {label} <ExternalLink size={12} color="var(--text-muted)" aria-hidden="true" /></a>
    : path ? <span title={`${path} - the link to Egnyte could not be made`} style={{ ...button, padding: 0, fontWeight: 400, color: 'var(--text-secondary)' }}><Icon size={16} aria-hidden="true" /> {label}: {folderName(path)}</span>
      : canEdit ? (
        <button type="button" className="secondary-btn" disabled={folderBusy} onClick={() => setPicking(which)} aria-haspopup="dialog"
          title={`No ${label.toLowerCase()} folder yet - pick it in Egnyte`}
          style={{ ...button, fontWeight: 500, color: 'var(--text-secondary)', borderStyle: 'dashed', boxShadow: 'none' }}><FolderPlus size={16} aria-hidden="true" /> Add {label} Folder</button>
      ) : <span style={{ ...button, ...muted, padding: 0, fontWeight: 400 }}><Icon size={16} aria-hidden="true" /> No {label.toLowerCase()} folder</span>);
  return (
    <div aria-label="Egnyte Folders" role="group" style={{ display: 'grid', gap: 4 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 10px', fontSize: 13 }}>
        {one('docs', 'Documents', FolderOpen, loan.docsPath, loan.docsUrl)}
        {one('statements', 'Statements', FileText, loan.statementsPath, loan.statementsUrl)}
      </div>
      {folderBusy && <div style={{ fontSize: 12, ...muted }}>Saving the folder...</div>}
      {folderError && <div role="alert" style={{ fontSize: 12, color: 'var(--bad-fg, #dc2626)' }}>{folderError}</div>}
      {picking && createPortal(
        <FolderPickModal startPath={(picking === 'docs' ? loan.docsPath : loan.statementsPath) || '/Shared'} showTree
          title={`${picking === 'docs' ? 'Documents Folder' : 'Statements Folder'} - Pick a Folder`}
          hint='Click through to the folder, then press "Use This Folder".'
          onPick={(p) => saveFolder(picking, p)} onClose={() => setPicking(null)} />,
        document.body,
      )}
    </div>
  );
}

/** Does the way the loan is read from the ledger need a look? (Then its line is a warning.) */
export const wiringNeedsLook = (loan) => loan.wiring === 'missing' || loan.wiring === 'unread' || !!loan.vendorUnread
  || (loan.wiring === 'ok' && !loan.closed && (loan.interestSource === 'none' || loan.interestSource === 'shared'));

// Twelve monthly payments sit in a year; two years of lines also hold twelve
// quarterly ones' last eight, and is quick to read. The rest is read when the
// history is opened.
const WINDOW_MONTHS = 24;
const NONE = [];

/** The payments. `to`: the day the list is on. `schedule`: the lender's payments, when their file was read. */
export default function LoanPayments({ loan, to, turn = 0, schedule = null, onOpenEntry, onLines = null }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const from = addMonths(`${String(to).slice(0, 7)}-01`, 1 - WINDOW_MONTHS);
  const ledger = loan.wiring === 'ok' || !!loan.interestAccount;
  const given = loan.kind === 'given';
  const recent = useHistory(loan, from, to, ledger, turn);
  const all = useHistory(loan, '', to, ledger && historyOpen, turn);
  const share = loan.interestShare > 0 && loan.interestShare < 1 ? loan.interestShare : 1;
  const others = loan.interestSharedWith || 0;
  const shareNote = share < 1 ? `GL ${(loan.interestAccounts || []).map((a) => a.code).join(', ')} is shared with ${others || 'other'} other ${others === 1 ? 'loan' : 'loans'} by balance: this loan's share is ${(share * 100).toFixed(1)}%.` : '';
  const vendorId = loan.interestSource === 'vendor' ? loan.vendorId || '' : '';
  const notVendors = loan.interestNotVendors || NONE;
  const owedAtEnd = loan.wiring === 'ok' ? loan.owed : null;
  const last = useMemo(() => splitPayments(paymentRows(recent.data, { given, interestShare: share, vendorId, notVendors, owedAtEnd })).last, [recent.data, given, share, vendorId, notVendors, owedAtEnd]);
  const older = useMemo(() => {
    const shown = new Set(last.map((r) => r.key));
    return paymentRows(all.data, { given, interestShare: share, vendorId, notVendors, owedAtEnd }).filter((r) => !shown.has(r.key));
  }, [all.data, last, given, share, vendorId, notVendors, owedAtEnd]);
  const loc = !!loan.lineOfCredit;
  const added = (rows) => (loc ? 'Draws' : rows.some((r) => Math.abs(r.draw) > 0.005) ? 'Added' : '');
  const lines = onLines ? (key, rows) => onLines(key, rows[rows.length - 1].date) : null;
  const failed = (text) => <div role="alert" style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{text}</div>;
  if (!ledger) return <div style={{ fontSize: 13, ...muted }}>This loan is kept by hand (not in Intacct), so there are no payments to show. Wire its principal and interest accounts under Edit Loan to read them.</div>;
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <section aria-label="Last 12 Payments" style={{ display: 'grid', gap: 6 }}>
        <h4 style={{ ...head, margin: 0 }}>Last 12 Payments</h4>
        {recent.error ? failed(recent.error)
          : !recent.data ? <SkeletonBlocks count={3} height={28} borderRadius={6} />
            : last.length ? <PaymentsTable label="Last 12 Payments" rows={last} added={loc ? 'Draws' : ''} schedule={schedule} showBalance={owedAtEnd != null && !recent.data.principal?.truncated} shareNote={shareNote} onOpenEntry={onOpenEntry} onTotal={lines} />
              : <div style={{ fontSize: 13, ...muted, padding: '6px 0' }}>No payments posted in the last two years.</div>}
        {(recent.data?.notes || []).length > 0 && <div style={{ fontSize: 12, color: 'var(--warn-fg)' }}><WarnMark />{recent.data.notes.join(' · ')}</div>}
      </section>
      <section aria-label="Payment History" style={{ display: 'grid', gap: 6 }}>
        <button type="button" onClick={() => setHistoryOpen((v) => !v)} aria-expanded={historyOpen}
          style={{ ...head, border: 'none', background: 'none', padding: 0, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, justifySelf: 'start' }}>
          {historyOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Payment History
          <span style={{ fontSize: 12, fontWeight: 400, ...muted, marginLeft: 4 }}>everything before these</span>
        </button>
        {historyOpen && (all.error ? failed(all.error)
          : !all.data ? <SkeletonBlocks count={3} height={28} borderRadius={6} />
            : !older.length ? <div style={{ fontSize: 13, ...muted }}>Nothing older on this loan.</div>
              : <>
                <PaymentsTable label="Payment History" rows={older} added={added(older)} schedule={schedule} showBalance={owedAtEnd != null && !all.data.principal?.truncated} shareNote={shareNote} onOpenEntry={onOpenEntry} />
                {all.data.principal?.truncated && <div style={{ fontSize: 12, ...muted }}>The newest {all.data.principal.lines.length} of {all.data.principal.total} lines are shown.</div>}
              </>)}
      </section>
    </div>
  );
}

/** One line: which accounts the loan is read from. Quiet, and a warning only when the wiring needs a look (Neil, 12/11/2026). */
export function LoanWiring({ loan, onDrill = null }) {
  if (loan.wiring !== 'ok' && !loan.interestAccount && !loan.glAccount) return null;
  // An account named here opens its ledger lines in Reports (item 33), up to
  // the period's end - `onDrill({ account, accountName })`.
  const accountLink = (code, title, text) => (onDrill && code
    ? <button type="button" className="acct-drill" onClick={() => onDrill({ account: code, accountName: title || '', from: '' })} title="Open the ledger lines on this account" style={{ textAlign: 'left' }}>{text}</button>
    : text);
  const look = wiringNeedsLook(loan);
  const principalPart = loan.glAccount
    ? <>principal from {loan.wiring === 'ok' ? accountLink(loan.glAccount, loan.glTitle, `GL ${loan.glAccount}${loan.glTitle ? ` ${loan.glTitle}` : ''}`) : `GL ${loan.glAccount}`}{loan.wiring === 'missing' ? ' (no lines in this entity on the ledger)' : loan.wiring === 'unread' ? ' (not read this time)' : ''}</>
    : <>principal kept by hand</>;
  const interestPart = loan.interestAccounts?.length
    ? <>interest from {loan.interestAccounts.map((a, i) => <span key={a.code}>{i ? ', ' : ''}{accountLink(a.code, a.title, `GL ${a.code}${a.title ? ` ${a.title}` : ''}`)}</span>)}{INTEREST_SOURCE[loan.interestSource] ? ` (${INTEREST_SOURCE[loan.interestSource]})` : ''}</>
    : <>no interest account linked</>;
  const vendorPart = loan.vendorId
    ? `${loan.vendorUnread ? 'the vendor lines of' : 'only the lines of'} ${loan.vendorName || loan.vendorId}${loan.vendorName ? ` (${loan.vendorId})` : ''}${loan.vendorUnread ? ' could not be read, so every line counts' : ''}`
    : '';
  return (
    <div aria-label="How It Is Read" style={{ fontSize: 12, color: look ? 'var(--warn-fg)' : 'var(--text-muted)', lineHeight: 1.5 }}>
      {look && <WarnMark size={11} />}Read from the ledger: {principalPart}; {interestPart}{vendorPart ? `; ${vendorPart}` : ''}.
      {look && ' Fix it under Edit Loan.'}
    </div>
  );
}
