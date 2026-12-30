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

// Accounting -> Loans & Financing, one loan opened under its row (Charmi and
// Neil, 10/03-10/04):
//   - "click a loan to see the details of payments": the ledger lines on the
//     loan's principal account and its interest account in the period shown,
//     one row per entry (principal, interest, draw), every entry number opens
//     the whole entry (EntryDetail, the Reports drill-down's window);
//   - "the entire payment history of the loan" in a section that opens and
//     closes, read from the first line on the account to the period's end,
//     with the balance after each entry;
//   - how the loan is wired: the principal account, the interest account
//     (wired by hand, matched by title, or shared), the original principal,
//     the trailing-12 NOI and debt service behind the DSCR, and the Egnyte
//     folders.
// Amortization schedules and stress tests plug in at the bottom (`extras`).
//
// Oct 7 (Charmi): Draws (the fact and the column) show only for a Line of
// Credit; when the loan's interest account is shared with other loans (by
// balance), the Interest Paid of each entry is this loan's share, so the
// table's total is the row's Interest Paid (the table read the whole shared
// account: 61,554.19 against the row's 38,891.83); an empty period says
// "No payments posted <range>"; the Egnyte folders show by name.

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
 *  `vendorId` (optional): only the lines of that vendor count as paid (the balance still walks every line). */
export function paymentRows(history, { given = false, owedAtEnd = null, interestShare = 1, vendorId = '' } = {}) {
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
  (history?.interest || []).forEach((acct) => (acct.lines || []).filter(theirs).forEach((l) => {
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

function PaymentsTable({ rows, showBalance, showDraws = true, shareNote = '', onOpenEntry, empty }) {
  const cw = useColumnWidths('loan-payments', {}, { min: 50 });
  if (!rows.length) return <div style={{ fontSize: 13, ...muted, padding: '6px 0' }}>{empty}</div>;
  const total = rows.reduce((t, r) => ({ principal: t.principal + r.principal, interest: t.interest + r.interest, draw: t.draw + r.draw }), { principal: 0, interest: 0, draw: 0 });
  return (
    <div style={{ overflowX: 'auto', border: '1px solid var(--border-color)', borderRadius: 8 }}>
      <table className="acct-lines" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, '--acct-row-py': '5px' }}>
        <thead>
          <tr style={{ background: 'var(--bg-secondary)' }}>
            {['Date', 'Entry', 'Description', 'Principal Paid', shareNote ? 'Interest Paid (Share)' : 'Interest Paid', 'Total Payment', ...(showDraws ? ['Draws'] : []), ...(showBalance ? ['Balance After'] : [])].map((h, i) => (
              <th key={h} aria-label={h} title={h.startsWith('Interest') && shareNote ? shareNote : undefined} style={headStyle(cw.width(h), { padding: '6px 10px', textAlign: i >= 3 ? 'right' : 'left', fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', whiteSpace: 'nowrap' })}>{h}<ColumnResizer {...cw.resizer(h, h)} /></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td>{formatDate(r.date)}</td>
              <td>{r.entryId ? <button type="button" className="acct-drill" onClick={() => onOpenEntry(r)} title="Open the whole entry">{r.entryNo || 'Entry'}</button> : (r.entryNo || '-')}</td>
              <td style={{ whiteSpace: 'normal' }} title={r.description}>{r.description || <span style={muted}>-</span>}</td>
              <td style={num}><Amount value={r.principal} zero="dash" /></td>
              <td style={num}><Amount value={r.interest} zero="dash" /></td>
              <td style={num}><Amount value={r.principal + r.interest} zero="dash" /></td>
              {showDraws && <td style={num}><Amount value={r.draw} zero="dash" /></td>}
              {showBalance && <td style={num}><Amount value={Math.abs(r.balanceAfter ?? 0)} /></td>}
            </tr>
          ))}
          <tr className="acct-grand">
            <td colSpan={3}>Total ({rows.length} {rows.length === 1 ? 'entry' : 'entries'})</td>
            <td style={num}><Amount value={total.principal} zero="dash" /></td>
            <td style={num}><Amount value={total.interest} zero="dash" /></td>
            <td style={num}><Amount value={total.principal + total.interest} zero="dash" /></td>
            {showDraws && <td style={num}><Amount value={total.draw} zero="dash" /></td>}
            {showBalance && <td />}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function useHistory(loan, from, to, enabled) {
  const [state, setState] = useState({ key: null, data: null, error: '' });
  const key = JSON.stringify([loan.id, from || '', to, loan.interestAccount || '', enabled]);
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
      .then(() => onSaved?.())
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

// The loan's payments in the period and its whole history, then ONE line at the
// foot that says how it is read from the ledger (Neil, 12/11/2026: the Wiring
// and Folders grid is gone - the folders lead the sheet, the original
// principal and the trailing-12 figures sit with the terms and the DSCR). The
// line is quiet, and a warning only when the wiring needs a look.
// `plain` (11/19/2026): inside the loan's sheet - no grey panel of its own.
export default function LoanDetail({ loan, from, to, onOpenEntry, onDrill = null, extras = null, plain = false }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const ledger = loan.wiring === 'ok' || !!loan.interestAccount;
  const given = loan.kind === 'given';
  const period = useHistory(loan, from, to, ledger);
  const all = useHistory(loan, '', to, ledger && historyOpen);
  const share = loan.interestShare > 0 && loan.interestShare < 1 ? loan.interestShare : 1;
  const others = loan.interestSharedWith || 0;
  const shareNote = share < 1 ? `GL ${(loan.interestAccounts || []).map((a) => a.code).join(', ')} is shared with ${others || 'other'} other ${others === 1 ? 'loan' : 'loans'} by balance: this loan's share is ${(share * 100).toFixed(1)}%.` : '';
  const loc = !!loan.lineOfCredit;
  const vendorId = loan.interestSource === 'vendor' ? loan.vendorId || '' : '';
  const periodRows = useMemo(() => paymentRows(period.data, { given, interestShare: share, vendorId }), [period.data, given, share, vendorId]);
  const allRows = useMemo(() => paymentRows(all.data, { given, interestShare: share, vendorId, owedAtEnd: loan.wiring === 'ok' ? loan.owed : null }), [all.data, given, share, vendorId, loan.wiring, loan.owed]);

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
  const wiring = (
    <div aria-label="How It Is Read" style={{ fontSize: 12, color: look ? 'var(--warn-fg)' : 'var(--text-muted)', lineHeight: 1.5 }}>
      {look && <WarnMark size={11} />}Read from the ledger: {principalPart}; {interestPart}{vendorPart ? `; ${vendorPart}` : ''}.
      {look && ' Fix it under Edit Loan.'}
    </div>
  );
  return (
    <div style={plain ? { display: 'grid', gap: 18 } : { display: 'grid', gap: 12, padding: '12px 14px 14px', background: 'var(--bg-secondary)', borderTop: '1px solid var(--border-color)' }} aria-label={`Details of ${loan.lender || loan.loanNo}`}>
      {!ledger ? (
        <div style={{ fontSize: 13, ...muted }}>This loan is kept by hand (not in Intacct), so there are no ledger lines to show. Wire its principal and interest accounts under Edit Loan to read them.</div>
      ) : (
        <>
          <section style={{ display: 'grid', gap: 6 }}>
            <div style={head}>Payments {from ? `${formatDate(from)} - ${formatDate(to)}` : `to ${formatDate(to)}`}</div>
            {period.error ? <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{period.error}</div>
              : !period.data ? <SkeletonBlocks count={1} height={60} borderRadius={8} />
                : <PaymentsTable rows={periodRows} showDraws={loc} shareNote={shareNote} onOpenEntry={onOpenEntry} empty={`No payments posted ${from ? `${formatDate(from)} - ${formatDate(to)}` : `to ${formatDate(to)}`}.`} />}
            {(period.data?.notes || []).length > 0 && <div style={{ fontSize: 12, color: 'var(--warn-fg)' }}><WarnMark />{period.data.notes.join(' · ')}</div>}
          </section>
          <section style={{ display: 'grid', gap: 6 }}>
            <button type="button" onClick={() => setHistoryOpen((v) => !v)} aria-expanded={historyOpen}
              style={{ ...head, border: 'none', background: 'none', padding: 0, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, justifySelf: 'start' }}>
              {historyOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Payment History
            </button>
            {historyOpen && (all.error ? <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{all.error}</div>
              : !all.data ? <SkeletonBlocks count={1} height={80} borderRadius={8} />
                : (
                  <>
                    <PaymentsTable rows={allRows} showDraws={loc} shareNote={shareNote} showBalance={loan.wiring === 'ok' && !all.data.principal?.truncated} onOpenEntry={onOpenEntry} empty="No lines on the principal or interest account yet." />
                    {all.data.principal?.truncated && <div style={{ fontSize: 12, ...muted }}>The newest {all.data.principal.lines.length} of {all.data.principal.total} lines are shown.</div>}
                  </>
                ))}
          </section>
        </>
      )}
      {ledger && wiring}
      {/* Plug-in area: amortization schedule and stress test (LoanAmortization.jsx, LoanStress.jsx). */}
      {extras}
    </div>
  );
}
