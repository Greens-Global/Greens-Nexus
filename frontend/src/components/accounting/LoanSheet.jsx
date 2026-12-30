import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Calculator, Gauge, Pencil, X } from 'lucide-react';
import Amount from './Amount';
import { formatDate } from '../../lib/datetime';
import { loanTypeLabel, useBackdropClose } from './LoanDialogs';
import LoanDetail, { LoanFolders } from './LoanDetail';
import { maturityWords } from './loansView';
import { WarnMark } from './warnMark';
import { mailto, telHref } from '../../directory/lib';
import { formatPhone } from '../../lib/phone';
import { guaranteeWords, recourseLabel } from './loanGuarantee';
import { prepayCost, prepayNext, prepayPercent, prepayWords } from './loanPrepay';

// Accounting -> Loans & Financing, one loan opened (Charmi, Teams 11/19/2026:
// "Can you clean the UI for loans and finance ... it is very hard to work
// with"; 11/04: "This page still looks very clumsy"). A loan used to open as
// a grey panel squeezed under its row, the width of the table, with its
// figures, wiring, folders, payments and the Amortization / Stress buttons
// spread across it. It is a sheet from the right now (CLAUDE.md popups rule),
// read top to bottom: the terms (typed ones change in place), what was paid
// in the period, then how the loan is wired, its Egnyte folders and its
// payments (LoanDetail, unchanged), and the two tools at the foot. Every
// figure is the row's own - nothing is worked out here.
//
// 12/11/2026 (Neil): it opens on ONE sentence - what is owed, the rate, the
// payment and when it matures, each typed term still changed in place - with
// the Egnyte folders right under it ("I like the folder to be easily seen").
// Then the rest of the terms, the period, the guarantee and the payments; how
// the loan is read from the ledger is one line at the foot, a warning only
// when it needs a look. Amortization Schedule and Stress Test sit beside
// Edit Loan in the header.
//
// 11/21/2026 (Neil): Guarantee, right under the terms - recourse and each
// guarantor with what they stand behind and when it falls away, as typed
// under Edit Loan (loanGuarantee.js). Guarantees are never added up.
//
// 12/30/2026 (Neil): Edit is the green button at the top right, beside the X.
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
  return (
    <div aria-label="Loan Officer" role="group" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 13 }}>
      <span><span style={{ color: 'var(--text-secondary)' }}>Loan Officer</span>{' '}
        {o.name ? <strong style={{ fontWeight: 600 }}>{o.name}</strong> : !o.phone && !o.email && <span style={muted}>{canEdit ? 'not recorded - add it under Edit Loan' : 'not recorded'}</span>}</span>
      {o.phone && <a href={telHref(o.phone)}>{formatPhone(o.phone)}</a>}
      {o.email && <a href={mailto(o.email)} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>{o.email}</a>}
    </div>
  );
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
 * `term(field, shown)` draws a typed term (Rate, Maturity, Monthly Payment, Covenant Minimum)
 * the way the table does - a button that changes it in place for an editor.
 */
export default function LoanSheet({ loan, from, to, canEdit, term, figure = null, today = localDay(), dscrText, rateText, onEdit, onPlan, onClose, blocked = false, onOpenEntry, onDrill, onSaved }) {
  const name = loan.lender || loan.loanNo || 'Loan';
  // A press on the dimmed page closes the sheet - not from under what is open over it.
  const backdrop = useBackdropClose(() => { if (!blocked) onClose(); });
  useEffect(() => {
    // Escape closes the sheet - not while something opened over it is up.
    const onKey = (e) => { if (e.key === 'Escape' && !blocked) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, blocked]);
  const sub = [loan.loanNo ? `Loan # ${loan.loanNo}` : '', loan.entityName || '', loan.internal ? 'Internal' : 'External'].filter(Boolean).join(' · ');
  const when = loan.maturity && !loan.closed ? maturityWords(loan.maturity, to) : null;
  // The lead sentence: each clause a typed term (Add for an editor when it is
  // missing, plain words for a reader), joined with commas.
  const clause = (field, has, shown, add, none) => (has ? shown : canEdit ? term(field, null, add) : <span style={muted}>{none}</span>);
  const clauses = [
    clause('ratePct', loan.ratePct != null, <>at {term('ratePct', rateText(loan))}</>, 'Add Rate', 'no rate typed'),
    // A line of credit has no set payment: said only when one is typed.
    ...(loan.lineOfCredit && loan.monthlyPayment == null ? [] : [clause('monthlyPayment', loan.monthlyPayment != null, <>{term('monthlyPayment', <Amount value={loan.monthlyPayment} />)} a month</>, 'Add Monthly Payment', 'no monthly payment typed')]),
    clause('maturity', !!loan.maturity, <>matures {term('maturity', formatDate(loan.maturity))}{when && <span className={`acct-loan-when ${when.tone}`}>{` - ${when.text}`}</span>}</>, 'Add Maturity', 'no maturity typed'),
  ];
  const balance = figure ? figure('balance') : loan.wiring === 'missing' || loan.wiring === 'unread' ? dash : money(loan.balance);
  const tool = { display: 'inline-flex', alignItems: 'center', gap: 6 };
  const body = (
    <div className="modal-overlay" role="presentation" {...backdrop} style={{ zIndex: SHEET_Z }}>
      <div className="modal-content nx-popup acct-loans" role="dialog" aria-modal="true" aria-label={name} style={{ width: 'max(72vw, 720px)' }}>
        <div className="modal-header" style={{ alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600, overflowWrap: 'anywhere' }}>{name}</h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>{sub}</div>
            <Flags loan={loan} style={{ marginTop: 4 }} />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <button type="button" className="secondary-btn" onClick={() => onPlan('amortization')} style={tool}><Calculator size={13} /> Amortization Schedule</button>
            <button type="button" className="secondary-btn" onClick={() => onPlan('stress')} style={tool}><Gauge size={13} /> Stress Test</button>
            {canEdit && <button type="button" className="primary-btn" onClick={onEdit} title="Edit Loan" style={tool}><Pencil size={13} /> Edit</button>}
            <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
          </div>
        </div>
        <div style={{ padding: '6px 24px 20px', display: 'grid', gap: 22, alignContent: 'start', flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <section aria-label="Summary" style={{ display: 'grid', gap: 10 }}>
            <p className="acct-loan-lead" style={{ margin: 0, fontSize: 15, lineHeight: 1.6, color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}>
              <strong style={{ fontWeight: 600 }}>{balance}</strong> owed as of {formatDate(to)}
              {clauses.map((c, i) => <span key={i}>, {c}</span>)}.
            </p>
            <LoanOfficer officer={loan.loanOfficer} canEdit={canEdit} />
            <LoanFolders loan={loan} canEdit={canEdit} onSaved={onSaved} />
          </section>
          <section aria-label="Terms" style={{ display: 'grid' }}>
            <h4 style={sectionTitle}>Terms</h4>
            <LineOfCredit loan={loan} />
            {/* A line's first credit is its first draw, not an original principal: said only when typed. */}
            {(!loan.lineOfCredit || loan.originalPrincipalEdited) && <Line label="Original Principal">{figure ? figure('original') : <>{money(loan.originalPrincipal)}{loan.originalPrincipalEdited && <span style={{ ...muted, fontSize: 12, marginLeft: 4 }}>edited</span>}</>}
              {loan.originalPrincipalDate && !loan.originalPrincipalEdited && <span style={{ ...muted, display: 'block', fontSize: 12 }}>{`on ${formatDate(loan.originalPrincipalDate)}`}</span>}
            </Line>}
            <Line label="Loan Type">{loanTypeLabel(loan.loanType) || dash}</Line>
            <Line label="DSCR" title={loan.dscr == null ? 'Nothing was serviced in the trailing twelve months' : undefined}>
              {loan.dscr == null ? dash : <span style={{ color: loan.belowCovenant ? 'var(--bad-fg, #dc2626)' : undefined, fontWeight: loan.belowCovenant ? 600 : undefined }}>{dscrText(loan)}</span>}
              {loan.dscr != null && loan.noiT12 != null && (
                <span style={{ ...muted, display: 'block', fontSize: 12 }}>
                  <>NOI <Amount value={loan.noiT12} /> over the entity's debt service <Amount value={loan.entityDebtServiceT12 ?? loan.debtServiceT12} />, trailing 12 months</>
                </span>
              )}
            </Line>
            {/* 11/21/2026: the minimum the DSCR is judged against. With none typed the 1.35x
                default applies, and the line says so - an assumption, not the loan documents. */}
            {loan.covenantMin != null && (
              <Line label="Covenant Minimum" title="Typed, not read from Intacct">
                {loan.covenantTyped
                  ? term('covenantMin', `${Number(loan.covenantMin).toFixed(2)}x`)
                  : <>{canEdit ? term('covenantMin', dash) : null}<span style={{ ...muted, fontSize: 12, marginLeft: canEdit ? 8 : 0 }}>{`None typed - the default ${Number(loan.covenantMin).toFixed(2)}x applies`}</span></>}
              </Line>
            )}
            <PrepayLine loan={loan} to={to} today={today} canEdit={canEdit} />
          </section>
          <section aria-label="In the Period" style={{ display: 'grid' }}>
            <h4 style={sectionTitle}>{from ? `${formatDate(from)} - ${formatDate(to)}` : `To ${formatDate(to)}`}</h4>
            <Line label="Principal Paid">{figure ? figure('principal') : money(loan.principalPaid, true)}</Line>
            <Line label="Interest Paid">{figure ? figure('interest') : money(loan.interestPaid, true)}</Line>
            <Line label="Debt Service">{figure ? figure('ds') : money(loan.debtService, true)}</Line>
            {loan.lineOfCredit && <Line label="Draws">{money(loan.draws, true)}</Line>}
          </section>
          <section aria-label="Guarantee" style={{ display: 'grid' }}>
            <h4 style={sectionTitle}>Guarantee</h4>
            <Line label="Recourse">{recourseLabel(loan.recourse) || dash}</Line>
            {(loan.guarantors || []).length ? loan.guarantors.map((g, i) => (
              <Line key={`${g.name}-${i}`} label={g.name}>
                {guaranteeWords(g)}
                {g.burnOff && <span style={{ ...muted, display: 'block', fontSize: 12 }}>{g.burnOff}</span>}
              </Line>
            )) : <Line label="Guarantors">{canEdit ? <span style={muted}>None recorded - add them under Edit Loan</span> : dash}</Line>}
          </section>
          <LoanDetail loan={loan} from={from} to={to} onOpenEntry={onOpenEntry} onDrill={onDrill} plain />
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}
