import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Calculator, ExternalLink, FileUp, Gauge, Hammer, Paperclip, Pencil, X } from 'lucide-react';
import { api } from '../../api';
import Amount from './Amount';
import { formatDate } from '../../lib/datetime';
import { openRecord } from '../../lib/recordKinds';
import { loanTypeLabel, useBackdropClose } from './LoanDialogs';
import LoanPayments, { LoanFolders, LoanWiring } from './LoanDetail';
import LoanCoverage from './LoanCoverage';
import { ScheduleCompare } from './LoanAmortization';
import { maturityWords, plainEntity } from './loansView';
import { useFileDrop } from './useFileDrop';
import { dialogKeyDown, useDialogFocus } from '../../lib/useDialogFocus';
import { WarnMark } from './warnMark';
import { mailto, telHref } from '../../directory/lib';
import { formatPhone } from '../../lib/phone';
import { guaranteeWords, recourseLabel } from './loanGuarantee';
import { prepayCost, prepayNext, prepayPercent, prepayWords } from './loanPrepay';

// Accounting -> Loans & Financing, one loan opened: a sheet from the right.
//
// The full pass of 12/31/2026 (Neil): "it's weird ... that the bank name shows
// up rather than the entity and the asset ... it should say the borrower first.
// And then the assets that are collateralized and then the lender and the loan
// number." So the title is the BORROWER, under it what secures the loan, then
// the lender and the loan number. Then, top to bottom, the way a person asks:
//   what is owed     one sentence (Neil, 12/11/2026), read only - a term is
//                    changed under Edit (12/31/2026) - and the Egnyte folders right under it
//   the terms        beside the DEBT COVERAGE - where it lands against the
//                    minimum, on one ruler (LoanCoverage.jsx), with Stress Test
//   what was paid    the last 12 payments, and the history closed under them
//   the schedule     the lender's own, dropped here or chosen, against the
//                    ledger; and the one built in Nexus
//   the guarantee    recourse and who stands behind it (never added up)
// and one quiet line on how it is read from the ledger. The figures of the
// list's period are the list's; this window never repeats them.
// Edit is the green button at the top right, beside the X (Neil, 12/30/2026).
//
// z-index 440: under the side panel's 450 (style.css .acct-side-panel - the
// journal entry and the ledger lines) and the shared overlay's 500 (Edit Loan,
// the schedule, the stress test), so everything opened from this sheet opens
// OVER it. At 480 an entry opened behind the sheet and could not be used
// (Neil, 12/30/2026).

export const SHEET_Z = 440;
const muted = { color: 'var(--text-muted)' };
const sectionTitle = { margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' };
const rowStyle = { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 16, padding: '7px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13 };
const valueStyle = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', minWidth: 0, overflowWrap: 'anywhere' };

function Line({ label, children, title }) {
  return (
    <div style={rowStyle} title={title}>
      <span style={{ color: 'var(--text-secondary)', flexShrink: 0 }}>{label}</span>
      <span style={valueStyle}>{children}</span>
    </div>
  );
}

const dash = <span style={muted}>-</span>;
const money = (v, zero = false) => (v == null ? dash : <Amount value={v} zero={zero ? 'dash' : undefined} />);
// A posted figure: the table's own drawing (it opens its ledger lines) when given.

/** The loan's flags in plain words (no chips), one quiet line. */
export function loanFlags(r) {
  const out = [];
  if (r.lineOfCredit) out.push({ key: 'loc', text: 'Line of Credit', tone: 'brand' });
  if (r.wiring === 'manual') out.push({ key: 'manual', text: 'Manual', tone: 'muted', title: 'Kept by hand - not in Intacct' });
  if (r.wiring === 'missing') out.push({ key: 'wiring', text: 'Check Wiring', tone: 'warn', title: `GL ${r.glAccount} has no lines in this entity on the ledger - check the principal account under Edit Loan.` });
  // 12/02/2026 review: the accounting app did not answer for this entity - not a wiring problem.
  if (r.wiring === 'unread') out.push({ key: 'unread', text: 'Not Read', tone: 'warn', title: "The ledger for this entity could not be read this time - its figures are blank. Open again to retry." });
  if (r.wiring === 'ok' && !r.closed && r.interestSource === 'none') out.push({ key: 'interest', text: 'Link Interest Account', tone: 'warn', title: 'No interest expense account is linked - pick it under Edit Loan so Interest Paid is read from the ledger.' });
  if (r.closed) out.push({ key: 'closed', text: 'Closed', tone: 'muted' });
  return out;
}
const TONE = { brand: 'var(--wk-brand, #2b45e1)', muted: 'var(--text-muted)', warn: 'var(--warn-fg)' };
export function Flags({ loan, style = null }) {
  const flags = loanFlags(loan);
  if (!flags.length) return null;
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', gap: '0 10px', fontSize: 12, fontWeight: 400, ...(style || {}) }}>
      {flags.map((f) => (
        <span key={f.key} title={f.title} style={{ color: TONE[f.tone], display: 'inline-flex', alignItems: 'center', gap: 3 }}>
          {f.tone === 'warn' && <WarnMark size={11} />}{f.text}
        </span>
      ))}
    </span>
  );
}

const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Prepayment Penalty (Neil, 12/28/2026): what is recorded, and what paying the loan off
 *  TODAY would cost over the balance the sheet shows - worked out here, never posted. */
function PrepayLine({ loan, to, today, canEdit }) {
  const words = prepayWords(loan.prepayment, today);
  const cost = prepayCost(loan, today);
  const small = { ...muted, display: 'block', fontSize: 12 };
  return (
    <Line label="Prepayment Penalty" title="Typed, not read from Intacct">
      {words || (canEdit ? <span style={muted}>Not recorded - add it under Edit Loan</span> : dash)}
      {cost?.amount != null && (
        <span style={{ display: 'block' }}>
          <Amount value={cost.amount} /> if paid off today
          <span style={small}>{prepayPercent(cost.percent)} of the balance as of {formatDate(to)}{cost.next ? `; ${prepayNext(cost.next)}` : ''}</span>
        </span>
      )}
      {cost?.quote && <span style={small}>The lender quotes the amount</span>}
      {cost?.needsDate && <span style={small}>{canEdit ? 'Add the loan date under Edit Loan to see the amount' : 'No loan date typed, so the amount is not worked out'}</span>}
      {loan.prepayment?.terms && <span style={small}>{loan.prepayment.terms}</span>}
    </Line>
  );
}

/** Who to call at the lender (Neil, 12/28/2026): the name, then the phone and email as links. */
function LoanOfficer({ officer, canEdit }) {
  const o = officer || {};
  if (!o.name && !o.phone && !o.email) return <span style={muted}>{canEdit ? 'Not recorded - add it under Edit Loan' : 'Not recorded'}</span>;
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '0 12px' }}>
      {o.name && <span>{o.name}</span>}
      {o.phone && <a href={telHref(o.phone)}>{formatPhone(o.phone)}</a>}
      {o.email && <a href={mailto(o.email)} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>{o.email}</a>}
    </span>
  );
}

const quiet = { border: 'none', background: 'none', padding: 0, font: 'inherit', color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 };

/** The assets that secure the loan, right under the borrower. Until somebody says, the properties the
 *  borrower OWNS - or the vehicle the loan names - are shown as that, not as collateral, with one press to confirm them. */
function Collateral({ loan, canEdit, onChoose, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const names = (list) => list.map((p, i) => (
    <span key={p.id}>{i > 0 && ', '}{p.open ? <button type="button" style={{ ...quiet, textAlign: 'left' }} title="Open it in Asset Management" onClick={() => openRecord(`property:${p.id}`)}>{p.name}</button> : p.name}{p.detail && <span style={muted}> ({p.detail})</span>}</span>
  ));
  const list = loan.collateral || [];
  const offered = loan.collateralSuggested || [];
  const hidden = loan.collateralHidden || 0;
  const confirm = () => {
    setBusy(true); setError('');
    (api.updateLoanSlow || ((id, b) => api.updateLoan(id, '', b)))(loan.id, { collateral: offered.map((p) => p.id) })
      .then((d) => onSaved?.(d)).catch((e) => setError(e?.message || 'Could not save the collateral.')).finally(() => setBusy(false));
  };
  if (loan.collateralRecorded) {
    if (!list.length && !hidden) return <div>Unsecured</div>;
    return <div>Secured by {names(list)}{hidden > 0 && `${list.length ? ' and ' : ''}${hidden} private ${hidden === 1 ? 'asset' : 'assets'}`}</div>;
  }
  if (!offered.length && !canEdit) return null;
  return (
    <div style={muted}>
      {offered.length ? <>{offered.some((p) => p.owner) ? 'The loan names' : 'The borrower owns'} <span style={{ color: 'var(--text-primary)' }}>{offered.map((p) => p.name).join(', ')}</span>{offered.map((p) => [p.detail, p.owner && `owned by ${p.owner}`].filter(Boolean).join(', ')).filter(Boolean).map((t) => ` (${t})`).join('')}.</> : 'Collateral not recorded.'}
      {canEdit && <>{' '}
        {offered.length > 0 && <><button type="button" style={quiet} disabled={busy} onClick={confirm}>{busy ? 'Saving...' : 'Confirm as Collateral'}</button>{' or '}</>}
        <button type="button" style={quiet} onClick={onChoose}>Choose Assets</button>
      </>}
      {error && <span role="alert" style={{ color: 'var(--bad-fg, #dc2626)' }}> {error}</span>}
    </div>
  );
}

/** The schedules kept for the loan, read once per opening and again after one is saved. */
function useSchedules(id, turn) {
  const [state, setState] = useState({ key: null });
  const key = `${id}|${turn}`;
  useEffect(() => {
    let live = true;
    api.getLoanSchedule(id)
      .then((d) => { if (live) setState({ key, built: d?.schedule || null, lender: d?.lender || null }); })
      .catch((e) => { if (live) setState({ key, failed: e?.message || 'no answer' }); });
    return () => { live = false; };
  }, [id, key]);
  return state;
}

/** What is left to draw on a line of credit: its limit less what is owed. */
function LineOfCredit({ loan }) {
  if (!loan.lineOfCredit) return null;
  const limit = Number(loan.creditLimit) || 0;
  const read = loan.wiring !== 'missing' && loan.wiring !== 'unread';
  const left = limit - (loan.debitBalance ? 0 : Number(loan.balance) || 0);
  return (
    <>
      <Line label="Credit Limit" title="Typed, not read from Intacct">{limit > 0 ? <Amount value={limit} /> : <span style={muted}>Not recorded</span>}</Line>
      {limit > 0 && read && (
        <Line label="Left to Draw" title="The credit limit less the balance">
          {left >= 0 ? <Amount value={left} /> : <span style={{ color: 'var(--bad-fg, #dc2626)' }}><Amount value={-left} /> over the limit</span>}
        </Line>
      )}
    </>
  );
}

/**
 * The typed terms (Rate, Maturity, Monthly Payment, Minimum DSCR) are read here and changed
 * under Edit, never in place (Neil, 12/31/2026). `figure(key)` is the list's own drawing of a posted figure. `onPlan(kind, { start, file })` opens the amortization
 * window or the stress test; `scheduleTurn` moves when a schedule was saved there.
 */
export default function LoanSheet({ loan, to, canEdit, figure = null, today = localDay(), rateText, onEdit, onPlan, onClose, blocked = false, scheduleTurn = 0, turn = 0, reading = false, onOpenEntry, onDrill, onLines = null, onSaved }) {
  const given = loan.kind === 'given';
  const name = plainEntity(loan.entityName) || loan.lender || loan.loanNo || 'Loan';
  // A press on the dimmed page closes the sheet - not from under what is open over it.
  const backdrop = useBackdropClose(() => { if (!blocked) onClose(); });
  const panel = useRef(null);
  useDialogFocus(panel);
  useEffect(() => {
    // Escape closes the sheet - not while something opened over it is up.
    const onKey = (e) => { if (e.key === 'Escape' && !blocked) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, blocked]);
  const kept = useSchedules(loan.id, scheduleTurn);
  const drop = useFileDrop((file) => onPlan('amortization', { start: 'upload', file }), canEdit);
  const lenderRows = kept.lender?.rows?.length ? kept.lender.rows : null;
  const when = loan.maturity && !loan.closed ? maturityWords(loan.maturity, to) : null;
  // The lead sentence: each clause a typed term, or that it is not typed yet, joined with commas.
  const clause = (has, shown, none) => (has ? shown : <span style={muted}>{none}</span>);
  const clauses = [
    clause(loan.ratePct != null, <>at {rateText(loan)}</>, 'no rate typed'),
    // A line of credit has no set payment: said only when one is typed.
    ...(loan.lineOfCredit && loan.monthlyPayment == null ? [] : [clause(loan.monthlyPayment != null, <><Amount value={loan.monthlyPayment} /> a month</>, 'no monthly payment typed')]),
    clause(!!loan.maturity, <>matures {formatDate(loan.maturity)}{when && <span className={`acct-loan-when ${when.tone}`}>{` - ${when.text}`}</span>}</>, 'no maturity typed'),
  ];
  const balance = figure ? figure('balance') : loan.wiring === 'missing' || loan.wiring === 'unread' ? dash : money(loan.balance);
  const tool = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 };
  const heading = (text, actions = null) => (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '6px 12px', minHeight: 30 }}>
      <h4 style={sectionTitle}>{text}</h4>
      {actions && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{actions}</div>}
    </div>
  );
  const pair = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(360px, 100%), 1fr))', gap: '26px 48px', alignItems: 'start' };
  const line3 = [loan.lender && (given ? `Lent to ${loan.lender}` : loan.lender), loan.loanNo ? `Loan # ${loan.loanNo}` : '', loanTypeLabel(loan.loanType), loan.internal ? 'Internal' : ''].filter(Boolean);
  const body = (
    <div className="modal-overlay" role="presentation" {...backdrop} style={{ zIndex: SHEET_Z }}>
      <div ref={panel} tabIndex={-1} onKeyDown={dialogKeyDown} className="modal-content nx-popup acct-loans" role="dialog" aria-modal="true" aria-label={`${name}${loan.lender ? ` - ${loan.lender}` : ''}`} style={{ width: 'max(72vw, 720px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }} {...drop.props}>
        <div className="modal-header" style={{ alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0, display: 'grid', gap: 3 }}>
            <h3 title={loan.entityCode ? `${loan.entityName} (${loan.entityCode})` : undefined} style={{ margin: 0, fontSize: 24, lineHeight: 1.2, fontWeight: 600, overflowWrap: 'anywhere' }}>{name}</h3>
            <div style={{ fontSize: 14, color: 'var(--text-primary)', lineHeight: 1.5 }}><Collateral loan={loan} canEdit={canEdit} onChoose={() => onEdit('collateral')} onSaved={onSaved} /></div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{line3.join(' · ')}</div>
            <Flags loan={loan} />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {canEdit && <button type="button" className="primary-btn" onClick={() => onEdit()} title="Edit Loan" style={tool}><Pencil size={13} /> Edit</button>}
            <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
          </div>
        </div>
        <div style={{ padding: '10px 24px 24px', display: 'grid', gap: 26, alignContent: 'start', flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <section aria-label="Summary" style={{ display: 'grid', gap: 10 }}>
            <p className="acct-loan-lead" style={{ margin: 0, fontSize: 15, lineHeight: 1.6, color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}>
              <strong style={{ fontWeight: 600 }}>{balance}</strong> owed as of {formatDate(to)}
              {clauses.map((c, i) => <span key={i}>, {c}</span>)}.
            </p>
            {reading && <div role="status" style={{ fontSize: 13, ...muted }}>Saved. Reading the ledger again for the figures - about a minute.</div>}
            <LoanFolders loan={loan} canEdit={canEdit} onSaved={onSaved} />
          </section>
          <div style={pair}>
            <section aria-label="Terms" style={{ display: 'grid' }}>
              {heading('Terms')}
              <LineOfCredit loan={loan} />
              {/* A line's first credit is its first draw, not an original principal: said only when typed. */}
              {(!loan.lineOfCredit || loan.originalPrincipalEdited) && <Line label="Original Principal">{figure ? figure('original') : <>{money(loan.originalPrincipal)}{loan.originalPrincipalEdited && <span style={{ ...muted, fontSize: 12, marginLeft: 4 }}>edited</span>}</>}
                {loan.originalPrincipalDate && !loan.originalPrincipalEdited && <span style={{ ...muted, display: 'block', fontSize: 12 }}>{`on ${formatDate(loan.originalPrincipalDate)}`}</span>}
              </Line>}
              <PrepayLine loan={loan} to={to} today={today} canEdit={canEdit} />
              <Line label="Loan Officer"><LoanOfficer officer={loan.loanOfficer} canEdit={canEdit} /></Line>
            </section>
            {!given && (
              <section aria-label="Debt Coverage" style={{ display: 'grid', gap: 8 }}>
                {heading('Debt Coverage (DSCR)', <button type="button" className="secondary-btn" onClick={() => onPlan('stress')} style={tool}><Gauge size={13} /> Stress Test</button>)}
                <LoanCoverage loan={loan} canEdit={canEdit} />
              </section>
            )}
          </div>
          <LoanPayments loan={loan} to={to} turn={turn} schedule={lenderRows} onOpenEntry={onOpenEntry} onLines={onLines} />
          <section aria-label="Amortization Schedule" style={{ display: 'grid', gap: 10, ...drop.style }}>
            {heading('Amortization Schedule', <>
              {(kept.lender || kept.built) && <button type="button" className="secondary-btn" onClick={() => onPlan('amortization')} style={tool}><Calculator size={13} /> Open Schedule</button>}
              {canEdit && <button type="button" className="secondary-btn" onClick={() => onPlan('amortization', { start: 'upload' })} style={tool}><FileUp size={13} /> {kept.lender ? 'Replace Lender\'s Schedule' : 'Upload Lender\'s Schedule'}</button>}
              {canEdit && !kept.built && <button type="button" className="secondary-btn" onClick={() => onPlan('amortization', { start: 'build' })} style={tool}><Hammer size={13} /> {lenderRows ? 'Build From the Lender\'s' : 'Build in Nexus'}</button>}
            </>)}
            {kept.failed ? <div role="alert" style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>The schedule could not be read: {kept.failed}.</div> : kept.key && (
              <>
                {kept.lender?.fileUrl && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px', fontSize: 12, ...muted }}>
                    <a className="secondary-btn" href={kept.lender.fileUrl} target="_blank" rel="noreferrer" title="Open the lender's file" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 34, padding: '0 14px', fontSize: 13, fontWeight: 600, textDecoration: 'none', maxWidth: '100%' }}>
                      <Paperclip size={15} color="var(--wk-brand, #2b45e1)" aria-hidden="true" /> <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{kept.lender.fileName || 'Lender\'s Schedule'}</span> <ExternalLink size={12} color="var(--text-muted)" aria-hidden="true" />
                    </a>
                    <span>{!lenderRows && 'Kept as a document - no payments were read from it. '}{canEdit && 'Drop a newer PDF or Excel file anywhere on this window to replace it.'}</span>
                  </div>
                )}
                {(lenderRows || kept.built) ? <div style={{ overflowX: 'auto' }}><ScheduleCompare loan={loan} lender={kept.lender} built={kept.built} asOf={to} /></div>
                  : !kept.lender && <div style={{ fontSize: 13, ...muted }}>{canEdit ? 'None kept yet. Drop the lender\'s PDF or Excel file anywhere on this window: Nexus keeps it here, reads its payments and compares them with the ledger.' : 'None kept yet.'}</div>}
              </>
            )}
          </section>
          <section aria-label="Guarantee" style={{ display: 'grid' }}>
            {heading('Guarantee')}
            <Line label="Recourse">{recourseLabel(loan.recourse) || (canEdit ? <span style={muted}>Not recorded - add it under Edit Loan</span> : dash)}</Line>
            {(loan.guarantors || []).length ? loan.guarantors.map((g, i) => (
              <Line key={`${g.name}-${i}`} label={g.name}>
                {guaranteeWords(g)}
                {g.burnOff && <span style={{ ...muted, display: 'block', fontSize: 12 }}>{g.burnOff}</span>}
              </Line>
            )) : <Line label="Guarantors">{canEdit ? <span style={muted}>None recorded - add them under Edit Loan</span> : dash}</Line>}
          </section>
          <LoanWiring loan={loan} onDrill={onDrill} />
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}
