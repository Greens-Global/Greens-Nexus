import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, Folder, X } from 'lucide-react';
import { SkeletonBlocks } from '../AsyncState';
import { api } from '../../api';
import Amount, { AmountInput, formatAmount } from './Amount';
import { EntityPicker, control } from './reportControls';
import { formatDate } from '../../lib/datetime';
import FolderPickModal from '../../egnyte/EgnyteFolderPick';
import { findEgnyteFolder, readEgnytePaste } from '../../egnyte/lib';
import GlAccountPick from './GlAccountPick';
import { WarnMark } from './warnMark';
import { DateField, localTodayISO } from '../../tasks/components';
import LoadingButton from '../../ui/LoadingButton';
import PhoneField from '../PhoneField';
import { dialog as appDialog } from '../../ui/dialog';
import { isBypassing } from '../../lib/dialogGuard';
import { dialogKeyDown, useDialogFocus } from '../../lib/useDialogFocus';
import { GUARANTEE_KINDS, MAX_GUARANTORS, RECOURSE, blankGuarantor, cleanGuarantors, guarantorsError, guarantorsStart } from './loanGuarantee';
import { PREPAY_KINDS, PREPAY_MAX_YEARS, PREPAY_TERMS_MAX, cleanPrepay, hasPenalty, prepayError, prepayStart } from './loanPrepay';

// Accounting -> Loans & Financing: Edit Loan and + Add > Manual (Charmi and
// Neil, 10/03-10/04).
//
// Edit Loan edits one fin_loans row - the same row Data > Loans keeps - and
// what Nexus keeps beside it:
//   Loan Name and Loan #     editable; the GL wiring stays as it is
//   Loan Type                Term Loan or Line of Credit (Oct 7: Draws show
//                            only for a line of credit); Automatic = read
//                            from the GL title ("LOC", "line of credit")
//   Principal Account        the liability the balance and the principal
//                            paid are read from (pick from the entity's
//                            accounts, or none: kept by hand)
//   Interest Account         the expense account the interest is read from;
//                            Automatic matches it by title
//   Original Principal       blank = the ledger's first credit on the account
//   Rate, Maturity, Monthly Payment   typed (the ledger cannot say them)
//   Prepayment Penalty       what paying it off early costs (12/28/2026, Neil):
//                            the kind, when it ends (a step-down: the loan date and
//                            the percent of each year), and the terms
//   Loan Officer             who to call at the lender: name, phone, email
//                            (12/28/2026) - typed, not a Nexus person
//   Credit Limit             a line of credit only (12/28/2026)
//   Guarantee                recourse and the guarantors (11/21/2026, Neil):
//                            each a name, Full / Limited (with its amount) /
//                            Carve-Outs Only, and the burn-off terms
//   Internal / External      intercompany loans start Internal
//   Documents Folder / Statements Folder  an Egnyte folder each: Browse picks
//                            it in the same Files picker as Save to Files, or
//                            paste the path or the Egnyte link; Clear unwires
//
// + Add > Manual: a loan that is not in Intacct - lender, entity, loan #,
// original principal, balance, rate, maturity, monthly payment, type,
// Internal / External and the two folders. + New > Line of Credit is the same
// form opened as one (12/28/2026, Neil: "make sure we can add a line of credit -
// this isn't an option"): its Credit Limit in place of the original principal.
//
// 12/30/2026 (Neil: "review ... the loan entry window"): the form opens on what
// people change - the terms, then the penalty, the guarantee, who to call and
// the folders - and how the loan is read from the ledger comes last. A date is
// picked from the calendar, never typed.
//
// Oct 7 (Charmi, 23:21 - "the pencil opens Change Loan and it closes by
// itself", a BLOCKER): the window closed on ANY click whose target was its
// backdrop. A real browser sends exactly that in two everyday cases jsdom
// never produces: the second click of a double-click on the pencil (the
// backdrop appears under the pointer after the first click, so the second
// lands on it), and a press that starts in a field and is released past the
// window's edge (selecting the old value to type over it - the browser
// fires the click on the common ancestor, the backdrop). The backdrop now
// closes only on a single click that was also PRESSED on the backdrop, and
// not in the first moments after the window opens; the window is portaled to
// <body> so nothing in the Loans table's layout can clip or re-target it.

const label = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const bad = { color: 'var(--bad-fg, #dc2626)', fontSize: 13 };   // plain words, never a boxed strip (Neil, 11/17/2026)
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 };
// auto-fill keeps the column width when a row has one or two fields (auto-fit stretches them).
const gridFill = { ...grid, gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' };
const hint = { fontSize: 11, color: 'var(--text-muted)', marginTop: 3 };
const full = { ...control, width: '100%' };
// Not `background`: the shorthand would wipe the arrow the country picker draws with it.
const phoneField = { ...control, background: undefined, backgroundColor: 'var(--bg-card)', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };
// Title Case at the title size, no uppercase eyebrow (11/19/2026 Loans clean-up).
const section = { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginTop: 4 };

export const LOAN_TYPES = [['term', 'Term Loan'], ['line_of_credit', 'Line of Credit']];
export const loanTypeLabel = (t) => (LOAN_TYPES.find(([k]) => k === t) || [null, 'Term Loan'])[1];
/** The last part of an Egnyte path, for a link's text. */
export const folderName = (p) => String(p || '').split('/').filter(Boolean).pop() || '';

/** Backdrop handlers that close only on a deliberate click on the backdrop:
 *  pressed AND released there, a single click, not right after opening. */
export function useBackdropClose(onClose, graceMs = 400) {
  const pressed = useRef(false);
  const openedAt = useRef(Number.POSITIVE_INFINITY);
  useEffect(() => { openedAt.current = Date.now(); }, []);
  return {
    onMouseDown: (e) => { pressed.current = e.target === e.currentTarget; },
    onClick: (e) => {
      const deliberate = e.target === e.currentTarget && pressed.current && (e.detail || 1) <= 1 && Date.now() - openedAt.current >= graceMs;
      pressed.current = false;
      if (deliberate) onClose();
    },
  };
}

/** A rate typed as a fraction (0.065 for 6.5%) or far too high (61 for 6.1): the hint under a Rate % box, or ''. */
export function rateHint(v) {
  const n = Number(v);
  if (n > 25) return `Is ${n}% right? It is far above any usual loan.`;
  return v !== '' && v != null && n > 0 && n < 1 ? `Did you mean ${+(n * 100).toFixed(3)}% rather than ${n}%?` : '';
}

// `dirty`: something typed would be lost - Escape, the backdrop and the X ask
// first (Discard / Keep Editing); Cancel is the deliberate way out.
// `submit`: the form's own submit button (a LoadingButton), in place of the plain one.
export function Dialog({ title, sub, onClose, onSubmit, busy, submitLabel, error, children, width = 720, footer = null, dirty = false, submit = null }) {
  const live = useRef({ dirty, asking: false });
  useEffect(() => { live.current.dirty = dirty; }, [dirty]);
  const tryClose = useCallback(() => {
    const l = live.current;
    if (l.asking) return;
    // isBypassing: the app-wide guard (lib/dialogGuard.js) already asked; this is its Discard.
    if (!l.dirty || isBypassing()) { onClose(); return; }
    l.asking = true;
    appDialog.confirm('You have unsaved changes. Discard them?', { title: 'Unsaved Changes', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true })
      .then((ok) => { l.asking = false; if (ok) onClose(); });
  }, [onClose]);
  const backdrop = useBackdropClose(tryClose);
  const panel = useRef(null);
  useDialogFocus(panel);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') tryClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tryClose]);
  // A banner at the top of a long form is out of sight after Save: bring it in.
  const errRef = useRef(null);
  useEffect(() => { if (error) errRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [error]);
  const body = (
    <div className="modal-overlay" role="presentation" {...backdrop}>
      <form ref={panel} tabIndex={-1} onKeyDown={dialogKeyDown} className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label={title} onSubmit={onSubmit} style={{ width: `max(72vw, ${width}px)`, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>{title}</h3>
            {sub && <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>{sub}</div>}
          </div>
          <button type="button" onClick={tryClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        {/* minmax(0, 1fr): the one column is the sheet's width, never its widest row's.
            Without it the column grew to a two-field row (431px) on a 390px phone
            and every right-hand field ran off the screen (found 11/21/2026). */}
        <div style={{ padding: '14px 24px 6px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, alignContent: 'start', flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {error && <div ref={errRef} role="alert" style={bad}>{error}</div>}
          {children}
        </div>
        {/* The fields scroll between the title and this row, so both stay in reach, and the row stands at the foot of a short form too. */}
        <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', padding: '10px 24px 16px', flexShrink: 0 }}>
          {footer}
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          {submit || <LoadingButton type="submit" busy={busy} disabled={busy}>{submitLabel}</LoadingButton>}
        </div>
      </form>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}

/** What to tell a person before the folder picker opens (Oct 22): Egnyte not
 *  set up on Nexus at all, or set up with per-person sign-in they have not
 *  done yet. '' = go ahead (also when the status itself could not be read). */
export function egnyteNotReady(status) {
  if (!status) return '';
  if (!status.configured) return 'Egnyte is not connected to Nexus yet, so folders cannot be browsed here. Paste the folder\'s path (/Shared/...) or its Egnyte link instead.';
  if (status.oauth?.mustConnect) return 'Your Egnyte account is not connected to Nexus yet. Connect it once under Files (Connect Egnyte), or paste the folder\'s path or Egnyte link here.';
  return '';
}

// An Egnyte folder: typed or pasted (path or link), or picked with Browse in
// the Files picker (the one Save to Files uses); Clear unwires it.
//
// Oct 22 (Charmi: "Can't reach Nexus right now" connecting a folder): Browse
// asks first whether Egnyte is connected for this person and says so in place
// instead of opening a picker that can only fail; the save behind it no longer
// rewrites the whole loan row (see editBody).
//
// 12/02/2026 (Neil: "when we copy the url from egnyte web it's not working.
// Make it work with the standard Egnyte web url (it has "%") in the URLs"):
// an address pasted here - or typed and left - becomes the folder at once
// (egnyte/lib.js readEgnytePaste, the one reader) and the box says what Egnyte
// answered: "Folder found" with Open in Egnyte, or that it could not open it.
// Browse opens at that folder. When Egnyte cannot be asked the box keeps the
// path and says nothing - the save still checks it.
export function EgnyteField({ id, labelText, value, url, onChange }) {
  const [browsing, setBrowsing] = useState(false);
  const [note, setNote] = useState('');
  const [checking, setChecking] = useState(false);
  const [found, setFound] = useState(null);   // what Egnyte said about `found.value`, the text then in the box
  const asked = useRef(0);
  const look = (raw) => {
    const read = readEgnytePaste(raw);
    if (!read) return false;
    const n = ++asked.current;
    const first = read.path || raw;
    if (read.path && read.path !== value) onChange(read.path);
    setNote('');
    setFound({ value: first, looking: true });
    findEgnyteFolder(raw).then((f) => {
      if (asked.current !== n) return;
      if (f?.path && !f.missing && f.path !== first) onChange(f.path);
      setFound(f ? { ...f, value: f.path && !f.missing ? f.path : first } : null);
    });
    return true;
  };
  const onPaste = (e) => {
    const text = e.clipboardData?.getData('text') || '';
    // An address replaces what is in the box; a piece of a path is pasted as typed.
    if (/egnyte\.com|storage\/files\/1/i.test(text) && look(text)) e.preventDefault();
  };
  const onBlur = () => { if (value && found?.value !== value) look(value); };
  const said = found && found.value === value ? found : null;
  const browse = () => {
    setNote('');
    if (!api.egnyteStatus) { setBrowsing(true); return; }
    setChecking(true);
    api.egnyteStatus()
      .then((s) => { const why = egnyteNotReady(s); if (why) setNote(why); else setBrowsing(true); })
      .catch(() => setBrowsing(true))
      .finally(() => setChecking(false));
  };
  return (
    <div>
      <label style={label} htmlFor={id}>{labelText}</label>
      <div style={{ display: 'flex', gap: 6 }}>
        <input id={id} type="text" value={value} onChange={(e) => onChange(e.target.value)} onPaste={onPaste} onBlur={onBlur} placeholder="/Shared/... or an Egnyte folder link" style={{ ...control, flex: 1, minWidth: 0 }} />
        <button type="button" className="secondary-btn" onClick={browse} disabled={checking} aria-haspopup="dialog" aria-label={`Browse for ${labelText}`}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, height: 30, padding: '0 10px' }}><Folder size={14} /> {checking ? 'Checking...' : 'Browse'}</button>
        {value && <button type="button" className="secondary-btn" onClick={() => onChange('')} aria-label={`Clear ${labelText}`} style={{ fontSize: 13, height: 30, padding: '0 10px' }}>Clear</button>}
        {url && <a href={url} target="_blank" rel="noreferrer" aria-label={`Open ${labelText} in Egnyte`} title="Open in Egnyte" style={{ ...control, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 30, padding: 0, color: 'var(--text-secondary)' }}><ExternalLink size={14} /></a>}
      </div>
      {note && <div role="status" style={{ ...hint, color: 'var(--warn-fg)' }}><WarnMark />{note}</div>}
      {said && !said.unchecked && (
        <div role="status" data-testid="egnyte-found" style={{ ...hint, color: said.looking ? 'var(--text-muted)' : said.missing ? 'var(--bad-fg, #dc2626)' : 'var(--ok-fg, #15803d)', fontWeight: said.looking ? 400 : 600 }}>
          {said.looking ? 'Checking in Egnyte...' : said.missing ? (said.message || 'Could not open that folder in Egnyte. Check the address, or use Browse.') : 'Folder found'}
          {!said.looking && !said.missing && said.webUrl && <a href={said.webUrl} target="_blank" rel="noreferrer" style={{ marginLeft: 8, fontWeight: 400 }}>Open in Egnyte</a>}
        </div>
      )}
      {browsing && createPortal(
        <FolderPickModal startPath={value && value.startsWith('/') ? value : readEgnytePaste(value)?.path || '/Shared'} showTree title={`${labelText} - Pick a Folder`}
          hint='Click through to the folder, then press "Use This Folder".'
          onPick={(p) => { onChange(p); setBrowsing(false); }} onClose={() => setBrowsing(false)} />,
        document.body,
      )}
    </div>
  );
}

const typeOptions = (
  <>
    <option value="external">External</option>
    <option value="internal">Internal</option>
  </>
);

/** Edit Loan's fields as the dialog opens on a loan. */
export function editStart(loan) {
  return {
    lender: loan.lender || '', loanNumber: loan.loanNo || '', glAccount: loan.glAccount || '',
    interestAccount: loan.interestAccountWired ?? (loan.interestSource === 'wired' ? loan.interestAccount : ''),
    originalPrincipal: loan.originalPrincipalEdited ? loan.originalPrincipal : null,
    balance: loan.wiring === 'manual' ? loan.balance : null,
    ratePct: loan.ratePct ?? '', rateType: loan.rateType || 'fixed', maturity: loan.maturity || '', monthlyPayment: loan.monthlyPayment ?? null,
    covenantMin: loan.covenantTyped ? loan.covenantMin : '', type: loan.internal ? 'internal' : 'external',
    loanType: loan.loanTypeGuessed === false ? loan.loanType || '' : '',
    docsPath: loan.docsPath || '', statementsPath: loan.statementsPath || '', notes: loan.notes || '', isActive: loan.isActive !== false,
    vendorId: loan.vendorId || '', vendorName: loan.vendorName || '',
    recourse: loan.recourse || '', guarantors: guarantorsStart(loan),
    prepayment: prepayStart(loan), creditLimit: loan.creditLimit ?? null,
    officer: { name: '', phone: '', email: '', ...(loan.loanOfficer || {}) },
    collateral: loan.collateralRecorded ? (loan.collateral || []).map((p) => p.id) : null,
  };
}

/** The loan officer as sent: { name, phone, email }, or null when all three are blank. */
export function cleanOfficer(o) {
  const t = (v) => String(v || '').split(/\s+/).filter(Boolean).join(' ');
  const out = { name: t(o?.name), phone: t(o?.phone), email: t(o?.email) };
  return out.name || out.phone || out.email ? out : null;
}

const numOr = (v, empty) => (v === '' || v == null ? empty : Number(v));

/**
 * The PUT body for Edit Loan: ONLY the fields changed since the dialog
 * opened (Oct 22). It used to send every field, so wiring a folder - kept by
 * Nexus - also re-saved the whole fin_loans row through the accounting app;
 * a slow accounting app then ran the save past the browser's limit and the
 * person read "Can't reach Nexus right now". {} = nothing changed.
 */
export function editBody(loan, start, d) {
  const body = {};
  const changed = (k) => d[k] !== start[k];
  if (changed('lender')) body.lender = d.lender.trim();
  if (changed('loanNumber')) {
    body.loanNumber = d.loanNumber.trim();
    // Cleared, and the number shown came from the loan row itself (Data >
    // Loans, a manual loan): clear it there too, or it would show again.
    const stored = String(loan.loanNoStored || '').trim();
    if (!body.loanNumber && stored && stored !== (loan.glAccount || '')) body.loanNo = '';
  }
  // Cleared = null: the server stores "not set", never a typed 0.
  if (changed('ratePct')) body.ratePct = numOr(d.ratePct, null);
  if (changed('rateType')) body.rateType = d.rateType;
  if (changed('maturity')) body.maturity = d.maturity || '';
  if (changed('monthlyPayment')) body.monthlyPayment = numOr(d.monthlyPayment, null);
  if (changed('covenantMin')) body.covenantMin = numOr(d.covenantMin, null);
  if (changed('notes')) body.notes = d.notes;
  if (changed('isActive')) body.isActive = d.isActive;
  if (changed('interestAccount')) body.interestAccount = d.interestAccount || null;
  if (changed('originalPrincipal')) body.originalPrincipal = d.originalPrincipal == null ? null : Number(d.originalPrincipal);
  if (d.docsPath.trim() !== start.docsPath) body.docsPath = d.docsPath.trim();
  if (d.statementsPath.trim() !== start.statementsPath) body.statementsPath = d.statementsPath.trim();
  if (changed('type')) body.internal = d.type === 'internal';
  if (changed('glAccount')) body.glAccount = d.glAccount;
  if (!d.glAccount && d.balance != null && (changed('balance') || changed('glAccount'))) body.balance = Number(d.balance);
  if (changed('loanType')) body.loanType = d.loanType;
  if (d.vendorId.trim() !== start.vendorId) {
    body.vendorId = d.vendorId.trim();
    body.vendorName = body.vendorId ? d.vendorName : '';
  }
  const prepayment = cleanPrepay(d.prepayment);
  if (JSON.stringify(prepayment) !== JSON.stringify(cleanPrepay(start.prepayment))) body.prepayment = prepayment.kind ? prepayment : null;
  const officer = cleanOfficer(d.officer);
  if (JSON.stringify(officer) !== JSON.stringify(cleanOfficer(start.officer))) body.loanOfficer = officer;
  if (JSON.stringify(d.collateral) !== JSON.stringify(start.collateral)) body.collateral = d.collateral;
  if (changed('creditLimit')) body.creditLimit = numOr(d.creditLimit, null);
  if (changed('recourse')) body.recourse = d.recourse;
  // The whole list each time, and only when what would be kept is different.
  const guarantors = cleanGuarantors(d.guarantors);
  if (JSON.stringify(guarantors) !== JSON.stringify(cleanGuarantors(start.guarantors))) body.guarantors = guarantors;
  return body;
}

/** The principal accounts offered: what the entity owes, then every AR and NR
 *  code - `receivable` is the server's one rule (Charmi, 12/18/2026 - the AR
 *  side was missing; Urmi, 12/20/2026 - the (NR) notes too). A loan already given out
 *  keeps the entity's other asset accounts too. `picked` stays on the list. */
export function principalAccounts(accounts, picked = '', { given = false, title = '' } = {}) {
  const all = accounts?.principal || [];
  const list = [
    ...all.filter((a) => a.section === 'liability').map((a) => ({ ...a, group: 'Owed by the Entity' })),
    ...all.filter((a) => a.receivable).sort((a, b) => a.code.localeCompare(b.code)).map((a) => ({ ...a, group: 'Owed to the Entity (AR and NR)' })),
    ...(given ? all.filter((a) => a.section === 'asset' && !a.receivable).map((a) => ({ ...a, group: 'Other Assets' })) : []),
  ];
  return picked && !list.some((a) => a.code === picked) ? [{ code: picked, title: title || '(not on this entity\'s ledger)' }, ...list] : list;
}
const isAsset = (accounts, code) => !!code && (accounts?.principal || []).some((a) => a.code === code && a.section === 'asset');
const GIVEN_HINT = 'An AR or NR account: this is money owed to the entity. It shows as a loan given and stays out of the total owed.';

const ASSET_KINDS = [['property', 'Properties'], ['vehicle', 'Vehicles'], ['equipment', 'Equipment']];
/** What secures the loan: nobody has said, unsecured, or the properties, vehicles and equipment ticked. `focus`: opened to choose them. */
function CollateralField({ loan, value, onChange, focus }) {
  const [list, setList] = useState(null);      // the assets this person may pick; null while loading, false = not read
  const [find, setFind] = useState('');
  const [kind, setKind] = useState('');
  const [unsecured, setUnsecured] = useState(Array.isArray(value) && !value.length && !loan.collateralHidden);
  const box = useRef(null);
  useEffect(() => {
    let alive = true;
    (api.getLoanCollateralChoices?.() || Promise.resolve(null)).then((d) => { if (alive) setList(d?.assets || []); }).catch(() => { if (alive) setList(false); });
    return () => { alive = false; };
  }, []);
  useEffect(() => { if (focus) { box.current?.scrollIntoView?.({ block: 'center' }); box.current?.querySelector('input')?.focus(); } }, [focus]);
  const own = new Set((loan.collateralSuggested || []).map((p) => p.id));
  const picked = new Set(value || []);
  // What is picked stays on the list even when this person could not pick it; the borrower's own come first.
  const all = [...(loan.collateral || []).filter((p) => !(list || []).some((x) => x.id === p.id)), ...(list || [])];
  const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rank = (p) => (picked.has(p.id) ? 0 : own.has(p.id) ? 1 : 2);
  const more = (p) => [p.detail, [p.city, p.state].filter(Boolean).join(', '), own.has(p.id) && !(loan.collateralSuggested || []).some((s) => s.id === p.id && s.owner) ? 'owned by the borrower' : p.kind && p.kind !== 'property' && p.owner ? `owned by ${p.owner}` : ''].filter(Boolean).join(' - ');
  const shown = all.filter((p) => (!kind || (p.kind || 'property') === kind) && words.every((w) => `${p.name} ${p.owner || ''} ${more(p)}`.toLowerCase().includes(w))).sort((a, b) => rank(a) - rank(b));
  const heading = (p) => (rank(p) === 0 ? 'Selected' : rank(p) === 1 ? 'Suggested' : ASSET_KINDS.find(([k]) => k === (p.kind || 'property'))?.[1]);
  const toggle = (id) => { const next = (value || []).filter((x) => x !== id); if (!picked.has(id)) next.push(id); setUnsecured(false); onChange(next.length ? next : null); };
  return (
    <div ref={box} role="group" aria-label="Collateral" style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 16px' }}>
        <input type="text" value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); /* a search, not the form's Save */ }} disabled={unsecured} placeholder="Find a property, vehicle or equipment" aria-label="Find an asset" style={{ ...full, width: 290 }} />
        <select value={kind} onChange={(e) => setKind(e.target.value)} disabled={unsecured} aria-label="Kind of Asset" style={{ ...full, width: 130 }}>
          <option value="">All Assets</option>
          {ASSET_KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}><input type="checkbox" checked={unsecured} onChange={(e) => { setUnsecured(e.target.checked); onChange(e.target.checked ? [] : null); }} /> Unsecured</label>
      </div>
      {!unsecured && <div style={{ maxHeight: 240, overflowY: 'auto', borderTop: '1px solid var(--border-color)', borderBottom: '1px solid var(--border-color)' }}>
        {list === false && <div role="alert" style={{ ...hint, padding: '8px 0', color: 'var(--bad-fg, #dc2626)' }}>Could not read the assets - close this and open it again.</div>}
        {list === null ? <SkeletonBlocks count={4} height={28} /> : !shown.length ? list && <div style={{ ...hint, padding: '8px 0' }}>{all.length ? 'Nothing matches.' : 'Nothing you can pick - assets are kept in Asset Management.'}</div> : shown.map((p, i) => (
          <Fragment key={p.id}>
          {heading(p) !== (i ? heading(shown[i - 1]) : '') && <div style={{ ...hint, fontWeight: 600, padding: '8px 0 2px' }}>{heading(p)}</div>}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
            <span>{p.name}{more(p) && <span style={{ color: 'var(--text-muted)' }}> - {more(p)}</span>}</span>
          </label>
          </Fragment>
        ))}
      </div>}
      {loan.collateralHidden > 0 && <div style={hint}>{loan.collateralHidden} private {loan.collateralHidden === 1 ? 'asset is' : 'assets are'} also collateral and stay as they are.</div>}
    </div>
  );
}

/** `focus`: 'collateral' opens on it. */
export function EditLoanDialog({ loan, to, focus = '', onClose, onSaved }) {
  const [start] = useState(() => editStart(loan));
  const [d, setD] = useState(start);
  const [accounts, setAccounts] = useState(null);   // { principal: [], interest: [] } | null while loading
  const [vendors, setVendors] = useState(null);     // [{ code, name, lines }] | null while loading
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch) => setD((x) => ({ ...x, ...patch }));
  useEffect(() => {
    let alive = true;
    if (!loan.entityCode) return undefined;
    const read = api.getLoanAccountsSlow || api.getLoanAccounts;
    read(loan.entityCode, to)
      .then((a) => { if (alive) setAccounts(a); })
      .catch(() => { if (alive) setAccounts({ principal: [], interest: [], failed: true }); });
    return () => { alive = false; };
  }, [loan.entityCode, to]);
  // The vendors on the loan's principal account and the entity's interest
  // accounts (Oct 22: "use the vendor code") - read once the accounts are in.
  useEffect(() => {
    let alive = true;
    if (!loan.entityCode || !accounts || !api.getLoanVendors) return undefined;
    const codes = [loan.glAccount, ...(loan.interestAccounts || []).map((a) => a.code), ...(accounts.interest || []).filter((a) => a.interest).map((a) => a.code)];
    api.getLoanVendors(loan.entityCode, [...new Set(codes.filter(Boolean))].slice(0, 8), to)
      .then((v) => { if (alive) setVendors(v?.vendors || []); })
      .catch(() => { if (alive) setVendors([]); });
    return () => { alive = false; };
  }, [loan.entityCode, loan.glAccount, loan.interestAccounts, accounts, to]);
  const pickVendor = (text) => {
    const code = text.trim();
    const hit = (vendors || []).find((v) => v.code === code);
    set({ vendorId: text, vendorName: hit ? hit.name : code === start.vendorId ? start.vendorName : '' });
  };
  const principalList = useMemo(() => principalAccounts(accounts, d.glAccount, { given: loan.kind === 'given', title: d.glAccount === loan.glAccount ? loan.glTitle : '' }),
    [accounts, d.glAccount, loan.kind, loan.glAccount, loan.glTitle]);
  const interestList = useMemo(() => {
    const list = accounts?.interest || [];
    return d.interestAccount && !list.some((a) => a.code === d.interestAccount) ? [{ code: d.interestAccount, title: '', interest: true }, ...list] : list;
  }, [accounts, d.interestAccount]);
  const auto = loan.interestSource !== 'wired' && loan.interestAccounts?.length
    ? `Automatic (now ${loan.interestAccounts.map((a) => `GL ${a.code}`).join(', ')}${loan.interestSource === 'shared' ? ', shared' : ''})` : 'Automatic';
  const ledgerOriginal = loan.originalPrincipalLedger;
  const autoType = loan.loanTypeGuessed === false ? 'Automatic (from the GL title)' : `Automatic (now ${loanTypeLabel(loan.loanType)})`;

  const [fieldErr, setFieldErr] = useState({});
  const setOfficer = (patch) => { setD((x) => ({ ...x, officer: { ...x.officer, ...patch } })); setFieldErr({}); };
  const setPrepay = (patch) => { setD((x) => ({ ...x, prepayment: { ...x.prepayment, ...patch } })); setFieldErr({}); };
  const prepay = d.prepayment;
  const isLine = d.loanType ? d.loanType === 'line_of_credit' : !!loan.lineOfCredit && loan.loanTypeGuessed !== false;
  const save = (e) => {
    e.preventDefault();
    if (busy) return;
    if (!d.lender.trim()) { setFieldErr({ lender: 'The loan needs a name.' }); document.getElementById('loan-lender')?.focus(); return; }
    const mail = cleanOfficer(d.officer)?.email;
    if (mail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) { setFieldErr({ officer: 'The loan officer\'s email is not an email address.' }); document.getElementById('loan-officer-email')?.focus(); return; }
    const penalty = prepayError(d.prepayment);
    if (penalty) { setFieldErr({ prepayment: penalty.text }); document.getElementById(penalty.field)?.focus(); return; }
    const guarantee = guarantorsError(d.guarantors);
    if (guarantee) { setFieldErr({ guarantors: guarantee }); return; }
    setFieldErr({});
    const body = editBody(loan, start, d);
    if (!Object.keys(body).length) { onClose(); return; }
    setBusy(true);
    setError('');
    const call = api.updateLoanSlow ? api.updateLoanSlow(loan.id, body) : api.updateLoan(loan.id, '', body);
    call.then(onSaved).catch((err) => { setError(err?.message || 'Could not save.'); setBusy(false); });
  };

  return (
    <Dialog title="Edit Loan" onClose={onClose} onSubmit={save} busy={busy} submitLabel="Save" error={error} dirty={Object.keys(editBody(loan, start, d)).length > 0}
      sub={<>{loan.entityName} ({loan.entityCode}) · balance <Amount value={loan.balance} /> as of {formatDate(to)}</>}>
      <div style={grid}>
        <div>
          <label style={label} htmlFor="loan-lender">Loan Name (Lender)</label>
          <input id="loan-lender" type="text" value={d.lender} maxLength={120} onChange={(e) => { set({ lender: e.target.value }); setFieldErr({}); }} aria-invalid={!!fieldErr.lender} aria-describedby={fieldErr.lender ? 'loan-lender-err' : undefined} style={full} />
          <FieldError id="loan-lender-err" text={fieldErr.lender} />
        </div>
        <div>
          <label style={label} htmlFor="loan-no">Loan #</label>
          <input id="loan-no" type="text" value={d.loanNumber} maxLength={60} placeholder="The lender's loan number" onChange={(e) => set({ loanNumber: e.target.value })} style={full} />
          <div style={hint}>{loan.glAccount ? `Not the GL code - that is GL ${loan.glAccount}.` : 'The number on the lender\'s statements.'}</div>
        </div>
        <div><label style={label} htmlFor="loan-type">Internal or External</label><select id="loan-type" value={d.type} onChange={(e) => set({ type: e.target.value })} style={full}>{typeOptions}</select></div>
        <div>
          <label style={label} htmlFor="loan-kind">Loan Type</label>
          <select id="loan-kind" value={d.loanType} onChange={(e) => set({ loanType: e.target.value })} style={full}>
            <option value="">{autoType}</option>
            {LOAN_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <div style={hint}>A Line of Credit has a credit limit and draws.</div>
        </div>
      </div>

      <div style={section}>Terms</div>
      <div style={grid}>
        <div><label style={label} htmlFor="loan-rate">Rate %</label><input id="loan-rate" type="number" step="0.001" min="0" value={d.ratePct} onChange={(e) => set({ ratePct: e.target.value })} style={full} /><RateHint value={d.ratePct} /></div>
        <div><label style={label} htmlFor="loan-rate-type">Fixed or Variable</label><select id="loan-rate-type" value={d.rateType} onChange={(e) => set({ rateType: e.target.value })} style={full}><option value="fixed">Fixed</option><option value="variable">Variable</option></select></div>
        <div><label style={label} htmlFor="loan-maturity">Maturity</label><span id="loan-maturity" style={{ ...full, display: 'flex', alignItems: 'center' }}><DateField value={d.maturity} onChange={(picked) => { const v = picked || ''; return set({ maturity: v }); }} placeholder="MM/DD/YYYY" title="Maturity" style={{ width: '100%' }} /></span></div>
        <div><label style={label} htmlFor="loan-payment">Monthly Payment</label><AmountInput id="loan-payment" value={d.monthlyPayment} onChange={(v) => set({ monthlyPayment: v })} style={full} /></div>
        <div><label style={label} htmlFor="loan-cov">Minimum DSCR</label><input id="loan-cov" type="number" step="0.01" min="0" value={d.covenantMin} onChange={(e) => set({ covenantMin: e.target.value })} placeholder="1.35" style={full} /><div style={hint}>From the loan documents. Blank = Nexus assumes 1.35.</div></div>
        {isLine && <div><label style={label} htmlFor="loan-limit">Credit Limit</label><AmountInput id="loan-limit" value={d.creditLimit} onChange={(v) => set({ creditLimit: v })} style={full} /><div style={hint}>The most that can be drawn.</div></div>}
        <div>
          <label style={label} htmlFor="loan-original">Original Principal</label>
          <AmountInput id="loan-original" value={d.originalPrincipal} onChange={(v) => set({ originalPrincipal: v })} placeholder={ledgerOriginal != null ? formatAmount(ledgerOriginal) : '0.00'} style={full} />
          <div style={hint}>{ledgerOriginal != null ? `Blank = the ledger's first credit, ${formatAmount(ledgerOriginal)}${loan.originalPrincipalDate ? ` on ${formatDate(loan.originalPrincipalDate)}` : ''}.` : 'Blank = the first credit on the principal account.'}</div>
        </div>
        {!d.glAccount && (
          <div>
            <label style={label} htmlFor="loan-balance">Balance</label>
            <AmountInput id="loan-balance" value={d.balance} onChange={(v) => set({ balance: v })} style={full} />
            <div style={hint}>Kept by hand: no principal account.</div>
          </div>
        )}
      </div>

      <div style={section}>Collateral</div>
      <CollateralField loan={loan} value={d.collateral} onChange={(v) => set({ collateral: v })} focus={focus === 'collateral'} />

      <div style={section}>Prepayment Penalty</div>
      <div style={gridFill}>
        <div>
          <label style={label} htmlFor="loan-prepay">Penalty</label>
          <select id="loan-prepay" value={prepay.kind} onChange={(e) => setPrepay({ kind: e.target.value })} style={full}>
            <option value="">Not Recorded</option>
            {PREPAY_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          {!prepay.kind && <div style={hint}>What it costs to pay the loan off early, and when that ends.</div>}
        </div>
        {prepay.kind === 'flat' && (
          <div><label style={label} htmlFor="loan-prepay-pct">% of the Balance</label><input id="loan-prepay-pct" type="number" step="0.001" min="0" max="100" value={prepay.percent} onChange={(e) => setPrepay({ percent: e.target.value })} style={full} /></div>
        )}
        {prepay.kind === 'step_down' && (
          <div>
            <label style={label} htmlFor="loan-prepay-starts">Loan Date</label>
            <span id="loan-prepay-starts" style={{ ...full, display: 'flex', alignItems: 'center' }}><DateField value={prepay.starts} onChange={(picked) => setPrepay({ starts: picked || '' })} placeholder="MM/DD/YYYY" title="Loan Date" style={{ width: '100%' }} /></span>
            <div style={hint}>The first day of year 1.</div>
          </div>
        )}
        {hasPenalty(prepay.kind) && prepay.kind !== 'step_down' && (
          <div>
            <label style={label} htmlFor="loan-prepay-ends">Penalty Ends</label>
            <span id="loan-prepay-ends" style={{ ...full, display: 'flex', alignItems: 'center' }}><DateField value={prepay.ends} onChange={(picked) => setPrepay({ ends: picked || '' })} placeholder="MM/DD/YYYY" title="Penalty Ends" style={{ width: '100%' }} /></span>
            <div style={hint}>The first day with no penalty.</div>
          </div>
        )}
      </div>
      {prepay.kind === 'step_down' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 10 }}>
          {prepay.steps.map((v, i) => (
            <div key={i} style={{ width: 84 }}>
              <label style={label} htmlFor={`loan-prepay-y${i + 1}`}>{`Year ${i + 1} %`}</label>
              <input id={`loan-prepay-y${i + 1}`} type="number" step="0.001" min="0" max="100" value={v ?? ''} onChange={(e) => setPrepay({ steps: prepay.steps.map((x, k) => (k === i ? e.target.value : x)) })} style={full} />
            </div>
          ))}
          {prepay.steps.length < PREPAY_MAX_YEARS && <button type="button" className="secondary-btn" onClick={() => setPrepay({ steps: [...prepay.steps, ''] })}>Add Year</button>}
        </div>
      )}
      {hasPenalty(prepay.kind) && (
        <div>
          <label style={label} htmlFor="loan-prepay-terms">Terms</label>
          <input id="loan-prepay-terms" type="text" value={prepay.terms} maxLength={PREPAY_TERMS_MAX} onChange={(e) => setPrepay({ terms: e.target.value })} placeholder="As the loan documents state it" style={full} />
        </div>
      )}
      <FieldError id="loan-prepay-err" text={fieldErr.prepayment} />

      <div style={section}>Guarantee</div>
      <div style={gridFill}>
        <div>
          <label style={label} htmlFor="loan-recourse">Recourse</label>
          <select id="loan-recourse" value={d.recourse} onChange={(e) => set({ recourse: e.target.value })} style={full}>
            <option value="">Not Recorded</option>
            {RECOURSE.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
      </div>
      {d.guarantors.map((g, i) => {
        const patch = (p) => { set({ guarantors: d.guarantors.map((x, j) => (j === i ? { ...x, ...p } : x)) }); setFieldErr({}); };
        const n = i + 1;
        return (
          <div key={i} role="group" aria-label={`Guarantor ${n}`} style={{ display: 'grid', gap: 10, paddingTop: 10, borderTop: '1px solid var(--border-color)' }}>
            <div style={gridFill}>
              <div>
                <label style={label} htmlFor={`loan-g-name-${i}`}>Guarantor</label>
                <input id={`loan-g-name-${i}`} type="text" value={g.name} maxLength={120} placeholder="As the guaranty names them" onChange={(e) => patch({ name: e.target.value })} style={full} />
              </div>
              <div>
                <label style={label} htmlFor={`loan-g-kind-${i}`}>Guarantee</label>
                <select id={`loan-g-kind-${i}`} value={g.kind} onChange={(e) => patch({ kind: e.target.value })} style={full}>
                  {GUARANTEE_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
              {g.kind === 'limited' && (
                <div>
                  <label style={label} htmlFor={`loan-g-amount-${i}`}>Limited To</label>
                  <AmountInput id={`loan-g-amount-${i}`} value={g.amount} onChange={(v) => patch({ amount: v })} style={full} />
                </div>
              )}
            </div>
            {/* The burn-off is a sentence: its own line, the row's Remove at its end. */}
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <label style={label} htmlFor={`loan-g-burn-${i}`}>Burn-Off</label>
                <input id={`loan-g-burn-${i}`} type="text" value={g.burnOff} maxLength={300} placeholder="When it steps down or falls away" onChange={(e) => patch({ burnOff: e.target.value })} style={full} />
              </div>
              <button type="button" className="secondary-btn" aria-label={`Remove Guarantor ${n}`}
                onClick={() => { set({ guarantors: d.guarantors.filter((_, j) => j !== i) }); setFieldErr({}); }}>Remove</button>
            </div>
          </div>
        );
      })}
      <FieldError id="loan-guarantors-err" text={fieldErr.guarantors} />
      {d.guarantors.length < MAX_GUARANTORS && (
        <div>
          <button type="button" className="secondary-btn" onClick={() => set({ guarantors: [...d.guarantors, blankGuarantor()] })}>Add Guarantor</button>
          {!d.guarantors.length && <div style={hint}>Who guaranteed the loan, for how much, and when the guarantee falls away.</div>}
        </div>
      )}

      <div style={section}>Loan Officer</div>
      {/* Wider than the other rows' columns: the phone carries its country code. */}
      <div style={{ ...grid, gridTemplateColumns: 'repeat(auto-fit, minmax(min(290px, 100%), 1fr))' }}>
        <div><label style={label} htmlFor="loan-officer-name">Name</label><input id="loan-officer-name" type="text" value={d.officer.name} maxLength={120} placeholder="Who to call at the lender" onChange={(e) => setOfficer({ name: e.target.value })} style={full} /></div>
        <div><label style={label} htmlFor="loan-officer-phone">Phone</label><PhoneField id="loan-officer-phone" value={d.officer.phone} onChange={(v) => setOfficer({ phone: v })} fieldStyle={phoneField} /></div>
        <div><label style={label} htmlFor="loan-officer-email">Email</label><input id="loan-officer-email" type="text" inputMode="email" value={d.officer.email} maxLength={200} onChange={(e) => setOfficer({ email: e.target.value })} style={full} /><FieldError id="loan-officer-err" text={fieldErr.officer} /></div>
      </div>

      <div style={section}>Egnyte Folders</div>
      <EgnyteField id="loan-docs" labelText="Documents Folder" value={d.docsPath} url={loan.docsUrl} onChange={(v) => set({ docsPath: v })} />
      <EgnyteField id="loan-statements" labelText="Statements Folder" value={d.statementsPath} url={loan.statementsUrl} onChange={(v) => set({ statementsPath: v })} />

      <div style={section}>Ledger Wiring</div>
      <div style={grid}>
        <div>
          <label style={label} htmlFor="loan-gl">Principal Account</label>
          <GlAccountPick id="loan-gl" accounts={principalList} value={d.glAccount} onChange={(v) => set({ glAccount: v })} none="None - kept by hand" disabled={!loan.entityCode} loading={accounts === null} />
          <div style={hint}>{accounts === null && loan.entityCode ? 'Reading the entity\'s accounts...' : accounts?.failed ? 'Could not read the accounts - close this and open it again.' : isAsset(accounts, d.glAccount) ? GIVEN_HINT : 'The balance and the principal paid (the debits in the period) are read from it.'}</div>
        </div>
        <div>
          <label style={label} htmlFor="loan-interest">Interest Account</label>
          <select id="loan-interest" value={d.interestAccount} onChange={(e) => set({ interestAccount: e.target.value })} style={full} disabled={!loan.entityCode}>
            <option value="">{auto}</option>
            {interestList.map((a) => <option key={a.code} value={a.code}>{a.code}{a.title ? ` ${a.title}` : ''}{a.interest ? '' : ' (not titled Interest)'}</option>)}
          </select>
          <div style={hint}>Interest paid is the net debits to this account in the period.</div>
        </div>
        <div>
          <label style={label} htmlFor="loan-vendor">Vendor (Lender)</label>
          <input id="loan-vendor" type="text" list="loan-vendor-list" value={d.vendorId} maxLength={60} onChange={(e) => pickVendor(e.target.value)} disabled={!loan.entityCode}
            placeholder={vendors === null && loan.entityCode ? 'Reading the vendors...' : 'None - every line on the accounts'} style={full} />
          <datalist id="loan-vendor-list">
            {(vendors || []).map((v) => <option key={v.code} value={v.code}>{`${v.name || v.code} - ${v.lines} ${v.lines === 1 ? 'line' : 'lines'}`}</option>)}
          </datalist>
          <div style={hint}>{d.vendorId.trim()
            ? `${d.vendorName || 'Vendor'}: Interest Paid and Principal Paid count only this vendor's lines.`
            : vendors && !vendors.length ? 'No vendor on the loan\'s accounts yet - type the Intacct vendor id.' : 'Pick the lender\'s vendor to count only its lines (an account shared by several loans).'}</div>
        </div>
      </div>

      <div><label style={label} htmlFor="loan-notes">Notes</label><input id="loan-notes" type="text" value={d.notes} maxLength={200} onChange={(e) => set({ notes: e.target.value })} style={full} /></div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
        <input type="checkbox" checked={d.isActive} onChange={(e) => set({ isActive: e.target.checked })} /> Active - unticked, the loan is closed and shows only under Closed Loans
      </label>
    </Dialog>
  );
}

const MANUAL_BLANK = { lender: '', entityCode: '', loanNo: '', originalPrincipal: null, balance: null, ratePct: '', rateType: 'fixed', maturity: '', monthlyPayment: null, type: 'external', loanType: 'term', docsPath: '', statementsPath: '', glAccount: '', interestAccount: '', creditLimit: null };

// The error a check names for one field, right under it.
function FieldError({ id, text }) {
  return text ? <div id={id} role="alert" style={{ ...hint, color: 'var(--bad-fg, #dc2626)' }}>{text}</div> : null;
}
// 0 < rate < 1 is almost always a fraction typed for a percent.
function RateHint({ value }) {
  const t = rateHint(value);
  return t ? <div role="status" style={{ ...hint, color: 'var(--warn-fg)' }}><WarnMark />{t}</div> : null;
}

export function ManualLoanDialog({ entities, showHistorical = false, loanType = 'term', onClose, onSaved }) {
  const [start] = useState(() => ({ ...MANUAL_BLANK, loanType }));
  const [id] = useState(() => globalThis.crypto?.randomUUID?.());   // one id for this form: pressed again after no answer, it is the same loan
  const [d, setD] = useState(start);
  const isLine = d.loanType === 'line_of_credit';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch) => setD((x) => ({ ...x, ...patch }));
  const [fieldErr, setFieldErr] = useState({});
  // The entity's accounts, as Edit Loan reads them (12/15/2026, Charmi: the
  // principal account and GL code picked on the way in). null = reading.
  const [accounts, setAccounts] = useState({ principal: [], interest: [] });
  useEffect(() => {
    let alive = true;
    if (!d.entityCode) return undefined;
    const read = api.getLoanAccountsSlow || api.getLoanAccounts;
    Promise.resolve().then(() => { if (alive) setAccounts(null); });
    read(d.entityCode, localTodayISO())
      .then((a) => { if (alive) setAccounts(a || { principal: [], interest: [] }); })
      .catch(() => { if (alive) setAccounts({ principal: [], interest: [], failed: true }); });
    return () => { alive = false; };
  }, [d.entityCode]);
  const principalList = useMemo(() => principalAccounts(accounts, d.glAccount), [accounts, d.glAccount]);
  const save = (e) => {
    e.preventDefault();
    if (busy) return;
    const errs = { ...(!d.lender.trim() && { lender: 'Give the loan a lender.' }), ...(!d.entityCode && { entity: 'Pick the entity the loan belongs to.' }) };
    setFieldErr(errs);
    if (errs.lender) { document.getElementById('manual-lender')?.focus(); return; }
    if (errs.entity) return;
    setBusy(true);
    setError('');
    api.createManualLoan({
      ...(id ? { id } : {}),
      lender: d.lender.trim(), entityCode: d.entityCode, loanNo: d.loanNo.trim(), originalPrincipal: isLine ? null : d.originalPrincipal, creditLimit: isLine ? d.creditLimit : null, balance: d.balance ?? 0,
      ratePct: d.ratePct === '' ? null : Number(d.ratePct), rateType: d.rateType, maturity: d.maturity || null, monthlyPayment: d.monthlyPayment, internal: d.type === 'internal',
      loanType: d.loanType, docsPath: d.docsPath.trim() || null, statementsPath: d.statementsPath.trim() || null,
      glAccount: d.glAccount || null, interestAccount: d.interestAccount || null,
    }).then(onSaved).catch((err) => { setError(err?.message || 'Could not add the loan.'); setBusy(false); });
  };
  return (
    <Dialog title={loanType === 'line_of_credit' ? 'Add a Line of Credit' : 'Add a Loan by Hand'} onClose={onClose} onSubmit={save} busy={busy} submitLabel={isLine ? 'Add Line of Credit' : 'Add Loan'} error={error} width={680} dirty={JSON.stringify(d) !== JSON.stringify(start)}
      sub="Pick its principal account to read the balance from the ledger, or leave it at None and keep the balance by hand here.">
      <div style={grid}>
        <div>
          <label style={label} htmlFor="manual-lender">Lender</label>
          <input id="manual-lender" type="text" value={d.lender} maxLength={120} onChange={(e) => { set({ lender: e.target.value }); setFieldErr((f) => ({ ...f, lender: '' })); }} aria-invalid={!!fieldErr.lender} aria-describedby={fieldErr.lender ? 'manual-lender-err' : undefined} style={full} autoFocus />
          <FieldError id="manual-lender-err" text={fieldErr.lender} />
        </div>
        <div>
          <span style={label} id="manual-entity-label">Entity</span>
          <EntityPicker entities={entities} value={d.entityCode} onChange={(code) => { set({ entityCode: code, glAccount: '', interestAccount: '' }); setFieldErr((f) => ({ ...f, entity: '' })); }} showHistorical={showHistorical}
            placeholder="Pick an Entity" active={false} style={{ ...full, maxWidth: 'none' }} />
          <FieldError text={fieldErr.entity} />
        </div>
        <div><label style={label} htmlFor="manual-no">Loan #</label><input id="manual-no" type="text" value={d.loanNo} maxLength={40} onChange={(e) => set({ loanNo: e.target.value })} style={full} /></div>
        {isLine
          ? <div><label style={label} htmlFor="manual-limit">Credit Limit</label><AmountInput id="manual-limit" value={d.creditLimit} onChange={(v) => set({ creditLimit: v })} style={full} /><div style={hint}>The most that can be drawn.</div></div>
          : <div><label style={label} htmlFor="manual-original">Original Principal</label><AmountInput id="manual-original" value={d.originalPrincipal} onChange={(v) => set({ originalPrincipal: v })} style={full} /></div>}
        <div>
          <label style={label} htmlFor="manual-balance">Balance</label>
          {d.glAccount
            ? <div style={{ ...hint, marginTop: 8 }}>Read from GL {d.glAccount}.</div>
            : <AmountInput id="manual-balance" value={d.balance} onChange={(v) => set({ balance: v })} style={full} />}
          {isLine && !d.glAccount && <div style={hint}>What is drawn now - leave it blank if nothing is.</div>}
        </div>
        <div><label style={label} htmlFor="manual-rate">Rate %</label><input id="manual-rate" type="number" step="0.001" min="0" value={d.ratePct} onChange={(e) => set({ ratePct: e.target.value })} style={full} /><RateHint value={d.ratePct} /></div>
        <div><label style={label} htmlFor="manual-rate-type">Fixed or Variable</label><select id="manual-rate-type" value={d.rateType} onChange={(e) => set({ rateType: e.target.value })} style={full}><option value="fixed">Fixed</option><option value="variable">Variable</option></select></div>
        <div><label style={label} htmlFor="manual-maturity">Maturity</label><span id="manual-maturity" style={{ ...full, display: 'flex', alignItems: 'center' }}><DateField value={d.maturity} onChange={(picked) => { const v = picked || ''; return set({ maturity: v }); }} placeholder="MM/DD/YYYY" title="Maturity" style={{ width: '100%' }} /></span></div>
        <div><label style={label} htmlFor="manual-payment">Monthly Payment</label><AmountInput id="manual-payment" value={d.monthlyPayment} onChange={(v) => set({ monthlyPayment: v })} style={full} /></div>
        <div><label style={label} htmlFor="manual-type">Internal or External</label><select id="manual-type" value={d.type} onChange={(e) => set({ type: e.target.value })} style={full}>{typeOptions}</select></div>
        <div><label style={label} htmlFor="manual-kind">Loan Type</label><select id="manual-kind" value={d.loanType} onChange={(e) => set({ loanType: e.target.value })} style={full}>{LOAN_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
      </div>
      <div style={section}>Ledger Wiring</div>
      <div style={grid}>
        <div>
          <label style={label} htmlFor="manual-gl">Principal Account (GL Code)</label>
          <GlAccountPick id="manual-gl" accounts={principalList} value={d.glAccount} onChange={(v) => set({ glAccount: v })} none="None - kept by hand" disabled={!d.entityCode || accounts === null} />
          <div style={hint}>{!d.entityCode ? 'Pick the entity first.' : accounts === null ? 'Reading the entity\'s accounts...' : accounts.failed ? 'Could not read the accounts - add it now and wire it under Edit Loan.' : isAsset(accounts, d.glAccount) ? GIVEN_HINT : 'The balance and the principal paid are read from it.'}</div>
        </div>
        <div>
          <label style={label} htmlFor="manual-interest">Interest Account</label>
          <select id="manual-interest" value={d.interestAccount} onChange={(e) => set({ interestAccount: e.target.value })} style={full} disabled={!d.entityCode || accounts === null}>
            <option value="">Automatic</option>
            {(accounts?.interest || []).map((a) => <option key={a.code} value={a.code}>{a.code}{a.title ? ` ${a.title}` : ''}{a.interest ? '' : ' (not titled Interest)'}</option>)}
          </select>
          <div style={hint}>Interest paid is the net debits to this account in the period.</div>
        </div>
      </div>
      <div style={section}>Egnyte Folders</div>
      <EgnyteField id="manual-docs" labelText="Documents Folder" value={d.docsPath} onChange={(v) => set({ docsPath: v })} />
      <EgnyteField id="manual-statements" labelText="Statements Folder" value={d.statementsPath} onChange={(v) => set({ statementsPath: v })} />
    </Dialog>
  );
}
