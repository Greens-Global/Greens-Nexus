import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext } from 'react';
import {
  FileSignature, Plus, X, CheckCircle, XCircle, Clock, Send, Trash2,
  Pencil, FileText, Download, ShieldCheck, Bell, ChevronRight, ChevronLeft,
  ChevronUp, ChevronDown, Eraser, Type, PenTool, Users, AlertTriangle,
  RefreshCw, Ban, UploadCloud, ZoomIn, ZoomOut, ArrowRight,
  CalendarDays, CheckSquare, ALargeSmall, Copy, Search,
  User, CircleDot, Check, Paperclip, Printer, Cloud, Save, FilePlus2, Briefcase,
  MoreVertical,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { PdfEditor } from './PdfEditor';
import { isDocx } from '../lib/docxFile';
import { RESERVED_TYPES as RESERVED_FIELD_TYPES, validateFieldValue, formatFieldValue } from '../lib/mergeFieldTypes';
import TypedFieldInput from './TypedFieldInput';
import EgnyteBrowser from './EgnyteBrowser';
import { useIsMobile } from '../lib/useIsMobile';
import { formatDate, formatDateTime, formatPacificDate, formatPacificDateTime } from '../lib/datetime';
import AccessCodeField from './AccessCodeField';
import { PhoneBox } from './PhoneField';
import AnchoredMenu from './AnchoredMenu';
import { useRole } from '../contexts/RoleContext';
import { Spinner, LoadingState, SkeletonBlocks } from './AsyncState';
import { MOTION, motionWait, prefersReducedMotion } from '../lib/motion';
import BreakAttestModal, { BreakStatement } from './BreakAttestModal';
import { PersonSelect, Modal, DateField } from '../tasks/components';
import { LayerLift } from '../lib/layerLift';
import { dialog } from '../ui/dialog';
import { HOLD_MAJOR_MS, HOLD_RECORD_MS } from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import SignTextField from './esign/SignTextField';
import { PdfDoc } from './esign/PdfDoc';
import { rcolor, SIGN_GREEN } from './esign/signerColors';
import useSignProgress from './esign/useSignProgress';
import { trimInk } from './esign/trimInk';
import { SIG_FONTS, fontReady } from './esign/signFonts';
import EnvelopeDocument from './esign/EnvelopeDocument';
import SendManyPanel from './esign/SendManyPanel';
import { suggestFromPdf, fieldsFor, linesNamed } from './esign/suggestFields';
import useFieldInHand from './esign/useFieldInHand';
import usePinchZoom from './esign/usePinchZoom';
import { kindOf, personOk, titleFor } from './esign/sendMany';
import { SORTS, sortRequests, stateLine, signedCount, signersOf, requestsCsv, downloadCsv } from './esign/sentRequests';
import { openRecord } from '../lib/recordKinds';
import { openFile, openTabNow } from '../lib/openFile';
import { copyText } from '../lib/copyText';
import { forgetCodeSent, recallCodeSent, rememberCodeSent } from '../lib/codeSent';
import { isTouchScreen } from '../lib/touch';

// ── HR Section C - Native E-Sign (DocuSign-style UX) ──────────────────────────
// Send wizard (Document → Recipients → Fields → Review) with color-coded
// recipients and a drag/resize field editor; guided signing with a START/NEXT
// tab, progress bar and adopt-signature modal. Wizard + signing render INSIDE
// the Nexus shell (in-flow panels via useFillHeight), never as full-screen
// overlays. Backend contracts unchanged. PublicSign.jsx reuses SignaturePad +
// SigningDoc for /sign/{token}.

const FIELD_RE = /\[\[(sign|initials|date|text|check):([a-z0-9_]+)(?::([^\]]*))?\]\]/g;
const MERGE_RE = /\{\{([a-z0-9_]+)\}\}/g;

// "Fully Executed" rather than "Completed": on a legal record the distinction
// that matters is whether EVERY required signer has signed, and that is the
// word the business uses for it (review section 14). An envelope with some but
// not all signatures in is "Partially Executed" - never "Pending", which reads
// as though nobody has done anything.
const REQ_STATUS = {
  pending:   { label: 'Awaiting Signatures', fg: 'hsl(var(--color-orange))', bg: 'hsla(var(--color-orange),0.12)' },
  partial:   { label: 'Partially Executed',  fg: 'hsl(var(--color-blue))',   bg: 'hsla(var(--color-blue),0.12)' },
  completed: { label: 'Fully Executed',      fg: 'hsl(var(--color-green))',  bg: 'hsla(var(--color-green),0.12)' },
  declined:  { label: 'Declined',            fg: 'hsl(var(--color-red))',    bg: 'hsla(var(--color-red),0.12)' },
  voided:    { label: 'Voided',              fg: 'var(--muted)',             bg: 'var(--mist)' },
  expired:   { label: 'Expired',             fg: 'var(--muted)',             bg: 'var(--mist)' },
};

// An envelope's badge key. `pending` splits in two depending on whether any
// signature is actually in, so a half-signed document never looks untouched.
const reqStatusKey = (r) => {
  if ((r?.status || '') !== 'pending') return r?.status || 'pending';
  const signers = (r?.parties || []).filter(p => ['signer', 'countersigner', 'witness']
    .includes(p.partyRole || 'signer'));
  return signers.some(p => p.status === 'signed') ? 'partial' : 'pending';
};
const PARTY_STATUS = {
  waiting:      { label: 'Waiting',      fg: 'var(--muted)' },
  notified:     { label: 'Notified',     fg: 'hsl(var(--color-blue))' },
  viewed:       { label: 'Viewed',       fg: 'hsl(var(--color-orange))' },
  signed:       { label: 'Signed',       fg: 'hsl(var(--color-green))' },
  approved:     { label: 'Approved',     fg: 'hsl(var(--color-green))' },
  acknowledged: { label: 'Acknowledged', fg: 'hsl(var(--color-green))' },
  declined:     { label: 'Declined',     fg: 'hsl(var(--color-red))' },
};

const _ord = (n) => n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`;

const FIELD_META = {
  sign:     { label: 'Signature',   Icon: PenTool,      w: 0.24, h: 0.055 },
  initials: { label: 'Initials',    Icon: Type,         w: 0.07, h: 0.035 },
  name:     { label: 'Name',        Icon: User,         w: 0.16, h: 0.03 },   // auto-filled from the recipient
  date:     { label: 'Date signed', Icon: CalendarDays, w: 0.12, h: 0.03 },
  text:     { label: 'Text',        Icon: ALargeSmall,  w: 0.2,  h: 0.032 },
  check:    { label: 'Checkbox',    Icon: CheckSquare,  w: 0.03, h: 0.022 },
  dropdown: { label: 'Dropdown',    Icon: ChevronDown,  w: 0.16, h: 0.032, opts: true },
  radio:    { label: 'Radio',       Icon: CircleDot,    w: 0.16, h: 0.09,  opts: true },
  // The signer attaches a file here - a certificate of insurance, a voided
  // check, a scanned license. The file is stored against the envelope and
  // hashed onto the certificate; the page itself records the filename.
  upload:   { label: 'File upload',  Icon: Paperclip,    w: 0.22, h: 0.04, labeled: true },
  // An Offer Field belongs to no signer: it is printed at send from the offer
  // HR typed (pay, start date, title...). Only a packet template's documents
  // can carry one - a one-off PDF send has nothing to print in it.
  merge:    { label: 'Offer Field',  Icon: Briefcase,    w: 0.2,  h: 0.032, merge: true },
};
// Mirrors routers/esign.py MERGE_FIELD_KEYS - the server is the authority.
export const MERGE_FIELDS = [
  ['salary', 'Salary'], ['start_date', 'Start Date'], ['job_title', 'Job Title'],
  ['department', 'Department'], ['employment_type', 'Employment Type'], ['supervisor', 'Supervisor'],
  ['effective_date', 'Effective Date'], ['full_name', 'Full Name'], ['first_name', 'First Name'],
  ['last_name', 'Last Name'], ['email', 'Email'], ['phone', 'Phone'], ['employee_code', 'Employee Code'],
  ['company', 'Company'], ['company_legal', 'Company Legal Name'], ['company_address', 'Company Address'],
  ['today', 'Date Sent'], ['old_title', 'Previous Title'], ['new_title', 'New Title'],
];
const MERGE_LABEL = Object.fromEntries(MERGE_FIELDS);

// Mirrors services/sign_uploads.ALLOWED - the server is the authority and
// rejects anything else, but the file picker should not offer what will bounce.
const UPLOAD_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.tif,.tiff';

// The signature canvas's LOGICAL size - what gets exported as the PNG and
// stamped into the document. A drawn signature keeps the height and takes the
// width of the box it is drawn in (fitPad), so both axes always scale
// together: a fixed 660 across a 350px phone stored every signature 1.9 times
// too wide (phone review, 01/01/2027). 660 is the typed signature's width and
// the most a drawn one is stored at (SIG_W * 3 pixels).
const SIG_W = 660;
const SIG_H = 216;
const SIG_INK = '#111827';

// ── Motion (motion pass, 11/03/2026) ─────────────────────────────────────────
// Nexus Sign moves on the app's motion tokens (style.css "Motion vocabulary",
// lib/motion.js): arrivals decelerate (--ease-out), nothing bounces, and
// everything stands still under reduced motion - including the smooth scrolls
// and the Web Animations below, which the stylesheet's reduced-motion rules
// cannot reach.
const EASE_OUT = 'cubic-bezier(.16,1,.3,1)';      // = --ease-out
const EASE_STANDARD = 'cubic-bezier(.4,0,.2,1)';  // for a there-and-back pulse
const scrollBehavior = () => (prefersReducedMotion() ? 'auto' : 'smooth');

// A content swap (a tab switch, a wizard step, the list giving way to the
// signing page) brings the new content in instead of snapping: a fade, plus a
// short slide in the direction of travel when `dx` is set. Web Animations
// with no fill, so nothing stays "animated" once it ends. Not on the first
// render - the surface's own arrival covers that - and never in tests or
// under reduced motion (motionWait returns 0 there).
function useSwapIn(ref, key, dx = 0) {
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = ref.current;
    if (!el?.animate || !motionWait(1)) return;
    el.animate([{ opacity: 0, transform: dx ? `translateX(${dx}px)` : 'none' }, { opacity: 1, transform: 'none' }],
      { duration: dx ? MOTION.md : MOTION.sm, easing: EASE_OUT });
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}

// True for the moment a list's rows first arrive (its data went from not
// loaded to loaded), so they rise in once (.nx-rise) - not again on every tab
// switch or refresh, which would make a cached list feel slow.
function useArrival(loaded) {
  const [state, setState] = useState(loaded ? 'settled' : 'waiting');
  if (loaded && state === 'waiting') setState('arriving');
  if (!loaded && state !== 'waiting') setState('waiting');
  useEffect(() => {
    if (state !== 'arriving') return undefined;
    const t = setTimeout(() => setState('settled'), 900);
    return () => clearTimeout(t);
  }, [state]);
  return state === 'arriving';
}
const riseClass = (on) => (on ? 'nx-rise' : undefined);
const riseStyle = (on, i) => (on ? { '--i': Math.min(i, 5) } : null);

// A field's label: weight, not an uppercase eyebrow (Neil, 11/17/2026).
const FL = { fontSize: 12, fontWeight: 600, color: 'var(--ink)', display: 'block', marginBottom: 6 };
// One row of the signer's phone "More" sheet: an icon and words, hairlines between.
const moreRow = { display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 52, padding: '8px 2px', background: 'none', border: 'none',
  borderBottom: '1px solid var(--line)', textAlign: 'left', fontSize: 15, color: 'var(--ink)', fontFamily: 'Inter,sans-serif', cursor: 'pointer' };

// Name box that auto-fills the email: type a teammate's name, matching people
// drop down beneath, picking one populates name + email. Free text stays as a
// custom (external) name. The Egnyte-Sign "add recipient" interaction.
// Up, Down and Enter choose from the suggestions, and a name typed out in
// full that belongs to one teammate fills their email when the box is left
// (B3, 12/10/2026: Enter used to leave "Jordan" typed and the email empty).
function exactTeammate(value, employees) {
  const q = String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q) return null;
  const hits = (employees || []).filter(e => e.workEmail && `${e.firstName || ''} ${e.lastName || ''}`.trim().toLowerCase().replace(/\s+/g, ' ') === q);
  return hits.length === 1 ? hits[0] : null;
}
function NameCombo({ value, employees, onChange, onPick, placeholder, style, invalid = false, inputProps = {} }) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  // Portaled (AnchoredMenu) so the send wizard's scrolling modal body can't
  // clip the matches; sized to the input it drops from.
  const inputRef = useRef(null);
  const [inputW, setInputW] = useState(0);
  const show = () => { setInputW(inputRef.current?.offsetWidth || 0); setOpen(true); };
  const matches = useMemo(() => {
    const q = String(value || '').trim().toLowerCase();
    if (!q) return [];
    return (employees || []).filter(e => e.workEmail &&
      (`${e.firstName} ${e.lastName}`.toLowerCase().includes(q) || String(e.workEmail).toLowerCase().includes(q))).slice(0, 6);
  }, [value, employees]);
  const listOpen = open && matches.length > 0;
  const choose = (e) => { onPick(e); setOpen(false); };
  const onKeyDown = (ev) => {
    if (!listOpen) return;
    if (ev.key === 'ArrowDown') { ev.preventDefault(); setHi(i => (i + 1) % matches.length); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); setHi(i => (i - 1 + matches.length) % matches.length); }
    else if (ev.key === 'Enter' || ev.key === 'Tab') {
      // Tab takes the highlighted one only when one is plainly meant: a
      // single suggestion. Enter always does.
      if (ev.key === 'Tab' && matches.length > 1) return;
      ev.preventDefault(); choose(matches[Math.min(hi, matches.length - 1)]);
    } else if (ev.key === 'Escape') { ev.stopPropagation(); setOpen(false); }
  };
  const onBlur = () => setTimeout(() => {
    setOpen(false);
    const one = exactTeammate(inputRef.current?.value, employees);
    if (one) onPick(one);
  }, 150);
  return (
    <div style={{ position: 'relative', ...style }}>
      <input ref={inputRef} className="form-input" style={{ width: '100%', ...(invalid ? INVALID : null) }} placeholder={placeholder || 'Full name - type to search teammates'}
        aria-invalid={invalid || undefined} aria-autocomplete="list" aria-expanded={listOpen} role="combobox" {...inputProps}
        value={value} onChange={e => { onChange(e.target.value); setHi(0); show(); }} onKeyDown={onKeyDown}
        onFocus={show} onBlur={onBlur} />
      <AnchoredMenu anchorRef={inputRef} open={listOpen} onClose={() => setOpen(false)} role="listbox"
        style={{ width: inputW || undefined, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10, boxShadow: 'var(--shadow-lg)' }}>
        {matches.map((e, i) => (
          <button key={e.id} role="option" aria-selected={i === hi} onMouseDown={ev => ev.preventDefault()} onMouseEnter={() => setHi(i)} onClick={() => choose(e)}
            style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', background: i === hi ? 'var(--mist)' : 'none', border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
            <span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{e.firstName} {e.lastName}</span>
            <span style={{ display: 'block', fontSize: 11, color: 'var(--muted)' }}>{e.workEmail}</span>
          </button>
        ))}
      </AnchoredMenu>
    </div>
  );
}
// A file's size in words people read: KB under a megabyte (a 3 KB file read
// "0.0 MB" - B8, 12/10/2026).
const fileSize = (bytes) => (bytes < 1048576
  ? `${Math.max(1, Math.round((bytes || 0) / 1024))} KB`
  : `${(bytes / 1048576).toFixed(1)} MB`);
// A box that still needs something, once Next has been pressed.
const INVALID = { borderColor: 'hsl(var(--color-red))', boxShadow: '0 0 0 1px hsl(var(--color-red))' };

// Egnyte-Sign-style right panel: numbered recipient list, a "place fields for"
// dropdown, and a 2-column field grid (drag onto the page, or select + click).
// Shared by the template-attachment placer and the send wizard's field step.
// `recipientsSlot` swaps the static list for an editable recipients section.
function FieldsPanel({ recipients, activeIdx, onPick, activeType, setActiveType, placed, recipientsSlot, width = 330, offerFields = false, note = null }) {
  const c = (recipients[activeIdx] || recipients[0] || { color: rcolor(0) }).color;
  const types = Object.entries(FIELD_META).filter(([, M]) => offerFields || !M.merge);
  return (
    <div style={{ width, borderLeft: '1px solid var(--line)', background: 'var(--card)', overflowY: 'auto', padding: '16px 18px', flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 12 }}>Recipients &amp; Fields</div>
      {recipientsSlot}
      <div style={{ display: 'grid', gap: 8 }}>
        {!recipientsSlot && recipients.map((r, i) => (
          <button key={i} onClick={() => onPick(i)}
            aria-pressed={i === activeIdx}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', cursor: 'pointer', textAlign: 'left', fontFamily: 'Inter,sans-serif', overflow: 'hidden',
              border: 'none', borderBottom: '1px solid var(--line)', borderRadius: 0, background: i === activeIdx ? 'var(--mist)' : 'none' }}>
            <span style={{ width: 22, height: 22, borderRadius: '50%', background: r.color.solid, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, flexShrink: 0 }}>{i + 1}</span>
            <span style={{ minWidth: 0 }}>
              <span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span>
              {r.sub && <span style={{ display: 'block', fontSize: 11, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.sub}</span>}
            </span>
          </button>
        ))}
      </div>
      {note}
      <div style={{ margin: '18px 0 6px' }}><label style={{ ...FL, fontSize: 13, fontWeight: 700, marginBottom: 0 }}>Fields For</label></div>
      <select className="form-input" value={activeIdx} onChange={e => onPick(+e.target.value)} style={{ width: '100%', fontWeight: 700 }}>
        {recipients.map((r, i) => <option key={i} value={i}>{r.label}</option>)}
      </select>
      {/* The field types are buttons you drag, drawn as an icon and a word -
          no box around each (Neil, 11/17/2026). The one in hand is marked. */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 8px', marginTop: 10 }}>
        {types.map(([ft, M]) => (
          <button key={ft} draggable onDragStart={e => e.dataTransfer.setData('field', ft)} onClick={() => setActiveType(ft)}
            title={activeType === ft ? 'Click the page to drop it - Escape puts it back' : 'Pick it up, then click the page - or drag it onto the document'}
            aria-pressed={activeType === ft} data-field-type={ft}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 8px', borderRadius: 7, cursor: 'grab', textAlign: 'left', fontFamily: 'Inter,sans-serif',
              border: 'none', background: activeType === ft ? 'var(--mist)' : 'none' }}>
            <M.Icon size={15} style={{ color: c.solid, flexShrink: 0 }} />
            <span style={{ fontSize: 13, fontWeight: activeType === ft ? 700 : 500, color: 'var(--ink)' }}>{M.label}</span>
          </button>
        ))}
      </div>
      <p data-hand-hint style={{ fontSize: 12, color: activeType ? 'var(--ink)' : 'var(--muted)', margin: '8px 0 0', lineHeight: 1.5 }}>
        {activeType
          ? `${FIELD_META[activeType]?.label || 'Field'} in hand - click the page where it goes. Escape puts it back.`
          : 'Pick a field, then click the page to drop it - or drag it on.'}
      </p>
      <div style={{ flex: 1 }} />
      <div style={{ marginTop: 14, fontSize: 12, fontWeight: 700, color: placed ? 'hsl(var(--color-green))' : 'var(--muted)' }}>
        {placed} field{placed === 1 ? '' : 's'} placed
      </div>
      <p style={{ fontSize: 11, color: 'var(--muted)', margin: '6px 0 0', lineHeight: 1.5 }}>
        Drag placed fields to move · corner handle resizes · × removes · ✎ edits choices.
        {offerFields && ' An Offer Field is printed from the offer at send (pay, start date, title) - it belongs to no signer.'}
      </p>
    </div>
  );
}

// Options editor for dropdown / radio fields (shared by both field placers).
function FieldOptionsModal({ field, onSave, onClose }) {
  const initial = field.options?.length ? [...field.options] : ['', ''];
  const [opts, setOpts] = useState(initial);
  // Deduped - twin values make radio selection ambiguous (both rows tick) and
  // the sealed PDF would fill both circles.
  const clean = [...new Set(opts.map(o => o.trim()).filter(Boolean))];
  const dirty = JSON.stringify(opts) !== JSON.stringify(initial);
  // The Modal's "Save your changes?" always offers Save Changes; with fewer
  // than two options there is nothing valid to save, so it keeps editing.
  const saveDirty = () => { if (clean.length >= 2) { onSave(clean); onClose(); } };
  return (
    <Modal zIndex={1500} onClose={onClose} isDirty={dirty} onSave={saveDirty}
      title={`${FIELD_META[field.type]?.label} Options`}
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close()}>Cancel</button>
          <button className="primary-btn" disabled={clean.length < 2} onClick={() => { onSave(clean); close(); }}
            style={{ opacity: clean.length < 2 ? 0.5 : 1 }}>Save Options</button>
        </>
      )}>
      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 10px' }}>The values the signer can choose from - at least two.</p>
      {opts.map((o, i) => (
        <div key={i} style={{ display: 'flex', gap: 6, marginBottom: 6, alignItems: 'center' }}>
          <input className="form-input" value={o} placeholder={`Option ${i + 1}`} autoFocus={i === opts.length - 1 && !o}
            onChange={e => setOpts(os => os.map((x, j) => j === i ? e.target.value : x))} style={{ flex: 1 }} />
          <button onClick={() => setOpts(os => os.filter((_, j) => j !== i))} disabled={opts.length <= 2}
            style={{ background: 'none', border: 'none', color: opts.length <= 2 ? 'var(--line)' : 'hsl(var(--color-red))', cursor: opts.length <= 2 ? 'default' : 'pointer', display: 'flex', padding: 4 }}><Trash2 size={13} /></button>
        </div>
      ))}
      <div>
        <button className="secondary-btn" onClick={() => setOpts(os => [...os, ''])}
          style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={12} /> Add Option</button>
      </div>
    </Modal>
  );
}
// Which offer value an Offer Field prints. Picked at placement so the box
// never sits on the page meaning nothing.
const MERGE_COLOR = { solid: '#0f766e', soft: 'rgba(15,118,110,0.10)' };
function MergeFieldModal({ field, onSave, onClose }) {
  const [key, setKey] = useState(field.merge || 'salary');
  return (
    <Modal zIndex={1500} onClose={onClose} title="Offer Field"
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close()}>Cancel</button>
          <button className="primary-btn" onClick={() => { onSave(key); close(); }}>Use This Field</button>
        </>
      )}>
      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 10px', lineHeight: 1.5 }}>
        This box is printed from the offer when the packet is sent - nobody types into it. Pick what it shows.
      </p>
      <select className="form-input" value={key} onChange={e => setKey(e.target.value)} style={{ width: '100%' }} autoFocus>
        {MERGE_FIELDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      {key === 'salary' && <p style={{ fontSize: 12, color: 'var(--muted)', margin: '8px 0 0' }}>Printed the way the typed pay reads, e.g. "$85,000.00 per year" or "₹7,00,000.00 per year".</p>}
    </Modal>
  );
}
// Label editor for upload fields (shared by both field placers). An upload box
// is the one field whose label the signer MUST read - "Field 3" tells nobody
// which certificate to attach - so it is editable at placement rather than
// defaulting to the type name forever.
function FieldLabelModal({ field, onSave, onClose }) {
  const initial = field.label || '';
  const [label, setLabel] = useState(initial);
  const [required, setRequired] = useState(field.required !== false);
  const dirty = label !== initial || required !== (field.required !== false);
  const save = () => { onSave({ label: label.trim(), required }); onClose(); };
  return (
    <Modal zIndex={1500} onClose={onClose} isDirty={dirty} onSave={save} title="Attachment Field"
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close()}>Cancel</button>
          <button className="primary-btn" onClick={() => { onSave({ label: label.trim(), required }); close(); }}>Save</button>
        </>
      )}>
      <label style={FL}>What Should the Signer Attach?</label>
      <input className="form-input" autoFocus value={label} style={{ width: '100%' }}
        placeholder="Certificate of insurance" onChange={e => setLabel(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') save(); }} />
      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '8px 0 14px' }}>
        Shown on the box the signer clicks, and named on the signing certificate.
      </p>
      <label style={{ display: 'flex', gap: 9, alignItems: 'flex-start', cursor: 'pointer' }}>
        <input type="checkbox" checked={required} onChange={e => setRequired(e.target.checked)}
          style={{ width: 15, height: 15, marginTop: 1, accentColor: 'var(--pine)' }} />
        <span style={{ fontSize: 13, lineHeight: 1.5 }}>
          Required - the signer cannot finish without attaching a file.
        </span>
      </label>
    </Modal>
  );
}
const initialsOf = (name) => (name || '').split(' ').slice(0, 3).map(w => w[0]?.toUpperCase() || '').join('') || '-';

// Full-page E-Sign screens (send wizard, signing) render IN the Nexus shell -
// an in-flow panel sized to the space under the header/HR tabs, not a
// fixed overlay that hides the sidebar (Neil: "keep it within Nexus").
// Measured because the chrome above varies (HR tabs, banners, mobile bar).
function useFillHeight(minH = 420) {
  const ref = useRef(null);
  const [h, setH] = useState(minH);
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
    const measure = () => {
      if (!ref.current) return;
      const bottomPad = window.matchMedia('(max-width: 900px)').matches ? 80 : 14;
      setH(Math.max(minH, window.innerHeight - ref.current.getBoundingClientRect().top - bottomPad));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [minH]);
  return [ref, h];
}
const fillPanelStyle = (h) => ({ height: h, display: 'flex', flexDirection: 'column', border: '1px solid var(--line)', borderRadius: 14, background: 'var(--bg, #f3f4f6)', overflow: 'hidden' });

// ── Signature pad - draw or type (with font styles), DocuSign "adopt" flow ────
// `zIndex`: the pad is a sheet portaled to <body>, so a host that is itself a
// higher sheet (Forms' fill sheet, 4100) passes a z above its own.
export function SignaturePad({ name = '', onAdopt, onClose, zIndex = 1400 }) {
  const [tab, setTab] = useState('type');
  const [typed, setTyped] = useState(name);
  const [font, setFont] = useState(0);
  const [hasInk, setHasInk] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const canvasRef = useRef(null);
  const strokes = useRef([]);
  const drawing = useRef(false);

  // Ink (motion pass, 11/03/2026). A stroke is a run of points joined by
  // quadratic curves through their midpoints, so a quick loop reads as a curve
  // rather than a polygon, and every point the pointer passed through is kept
  // (coalesced events). Finished strokes live on a layer of their own
  // (`ink.base`, an offscreen canvas); while the pen moves, each frame - at
  // most one per display refresh, however fast the pointer reports - copies
  // that layer and paints only the stroke in progress, ending in a short
  // straight reach to the pen so the ink never trails it. Undo and Clear
  // repaint the layer from the stroke list with the same curves.
  const ink = useRef({ raf: 0, rect: null, base: null });
  const pen = (ctx) => { ctx.strokeStyle = SIG_INK; ctx.fillStyle = SIG_INK; ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; };
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  function paintStroke(ctx, pts) {
    const last = pts[pts.length - 1];
    if (pts.length === 1) { ctx.beginPath(); ctx.arc(last.x, last.y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill(); return; }
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let k = 1; k <= pts.length - 2; k++) {
      const m = mid(pts[k], pts[k + 1]);
      ctx.quadraticCurveTo(pts[k].x, pts[k].y, m.x, m.y);
    }
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }
  // The pad in its own units: SIG_H tall and as wide as the box on screen is
  // in proportion, so a stroke is stored in the shape it was drawn.
  const pad = useRef({ w: SIG_W, h: SIG_H });
  function boxOfPad() {
    const c = canvasRef.current;
    return c?.clientWidth && c?.clientHeight ? { w: SIG_H * c.clientWidth / c.clientHeight, h: SIG_H } : { w: SIG_W, h: SIG_H };
  }
  // A canvas the size of the pad in device pixels, drawing in pad units.
  function sizeLayer(c) {
    const { w, h } = pad.current;
    const scale = Math.min(window.devicePixelRatio || 1, (SIG_W * 3) / w);
    c.width = Math.round(w * scale); c.height = Math.round(h * scale);
    const ctx = c.getContext('2d');
    ctx.setTransform(c.width / w, 0, 0, c.height / h, 0, 0);
    pen(ctx);
    return ctx;
  }
  // The box changed (a rotated phone, a resized window): the pad follows it,
  // and ink that would fall off a narrower one is drawn smaller, never squeezed.
  function fitPad() {
    const c = canvasRef.current;
    if (!c) return;
    const next = boxOfPad();
    const k = next.w / pad.current.w;
    if (k < 1) for (const st of strokes.current) for (const p of st) { p.x *= k; p.y *= k; }
    pad.current = next;
    sizeLayer(c);
    ink.current.base = ink.current.base || document.createElement('canvas');
    sizeLayer(ink.current.base);
    redraw();
  }
  // The finished strokes onto the layer (all but the one in progress).
  function paintBase(list) {
    const base = ink.current.base; if (!base) return;
    const ctx = base.getContext('2d');
    ctx.clearRect(0, 0, pad.current.w, pad.current.h);
    pen(ctx);
    for (const st of list) paintStroke(ctx, st);
  }
  // The layer, then the stroke in progress (if any), onto the visible pad.
  function present(active) {
    const c = canvasRef.current; const base = ink.current.base;
    if (!c || !base) return;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, pad.current.w, pad.current.h);
    ctx.drawImage(base, 0, 0, pad.current.w, pad.current.h);
    if (active) { pen(ctx); paintStroke(ctx, active); }
  }
  function redraw() {
    paintBase(strokes.current);
    present(null);
    setHasInk(strokes.current.length > 0);
  }
  function paintFrame() {
    ink.current.raf = 0;
    present(drawing.current ? strokes.current[strokes.current.length - 1] : null);
  }

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return undefined;
    fitPad();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => { if (Math.abs(boxOfPad().w - pad.current.w) > 1) fitPad(); });
    ro.observe(c);
    return () => ro.disconnect();
    // fitPad reads only refs and a state setter, so a new copy each render changes nothing.
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  const pos = (e, r) => ({ x: (e.clientX - r.left) * (pad.current.w / r.width), y: (e.clientY - r.top) * (pad.current.h / r.height) });
  const down = (e) => {
    const st = ink.current;
    st.rect = canvasRef.current.getBoundingClientRect();
    drawing.current = true;
    strokes.current.push([pos(e, st.rect)]);
    try { e.target.setPointerCapture?.(e.pointerId); } catch { /* a pointer the browser no longer tracks */ }
    if (!hasInk) setHasInk(true);
    paintFrame();
  };
  const move = (e) => {
    if (!drawing.current) return;
    const st = ink.current; const s = strokes.current[strokes.current.length - 1];
    const evs = e.nativeEvent?.getCoalescedEvents?.() || [];
    for (const ev of evs.length ? evs : [e]) {
      const p = pos(ev, st.rect); const q = s[s.length - 1];
      if (Math.abs(p.x - q.x) + Math.abs(p.y - q.y) >= 0.6) s.push(p);
    }
    if (!st.raf) st.raf = requestAnimationFrame(paintFrame);
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false;
    const st = ink.current;
    if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
    // The finished stroke joins the layer; the pad shows the layer alone.
    const base = st.base;
    if (base) { const ctx = base.getContext('2d'); pen(ctx); paintStroke(ctx, strokes.current[strokes.current.length - 1]); }
    present(null);
  };
  useEffect(() => () => { if (ink.current.raf) cancelAnimationFrame(ink.current.raf); }, []);

  async function adopt() {
    if (tab === 'draw') {
      if (!strokes.current.length) return;
      onAdopt({ kind: 'drawn', data: trimInk(canvasRef.current).toDataURL('image/png') });
    } else {
      if (!typed.trim() || adopting) return;
      setAdopting(true);                     // one signature, however often it is pressed meanwhile
      await fontReady(SIG_FONTS[font], typed.trim());
      setAdopting(false);
      // Typed signatures render the chosen style to a PNG so the sealed PDF
      // shows exactly what the signer adopted (not a generic oblique).
      const c = document.createElement('canvas');
      const scale = 2;
      c.width = SIG_W * scale; c.height = Math.round(SIG_H * 0.82) * scale;
      const ctx = c.getContext('2d');
      ctx.scale(scale, scale);
      ctx.fillStyle = '#111827';
      ctx.font = `52px ${SIG_FONTS[font]}, cursive`;
      // A long name is made smaller, never cut off or wrapped.
      const wide = ctx.measureText(typed.trim()).width;
      if (wide > SIG_W - 60) ctx.font = `${Math.floor(52 * (SIG_W - 60) / wide)}px ${SIG_FONTS[font]}, cursive`;
      ctx.textBaseline = 'middle';
      ctx.fillText(typed.trim(), 30, 80);   // room for the first letter's flourish
      onAdopt({ kind: 'drawn', data: trimInk(c).toDataURL('image/png'), typedName: typed.trim() });
    }
  }

  const seg = (id, label, Icon) => (
    <button key={id} onClick={() => setTab(id)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 20px', borderRadius: 9, fontSize: 13, fontWeight: 700, fontFamily: 'Inter,sans-serif', cursor: 'pointer', border: '1px solid var(--line)', background: tab === id ? 'var(--wk-brand)' : 'var(--card)', color: tab === id ? '#fff' : 'var(--ink)' }}>
      <Icon size={14} /> {label}
    </button>
  );

  // A drawn stroke or a typed name beyond the pre-filled default would
  // otherwise be silently lost on an outside click - a legally meaningful
  // loss for a signature specifically.
  const dirty = tab === 'draw' ? hasInk : typed.trim() !== (name || '').trim();
  const canAdopt = !!(tab === 'draw' ? hasInk : typed.trim());

  return (
    <Modal zIndex={zIndex} onClose={onClose} isDirty={dirty}
      // "Save Changes" on the close question adopts; with nothing to adopt
      // (a cleared name) it keeps the pad open instead.
      onSave={() => { if (canAdopt) adopt(); }}
      title={(
        <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <PenTool size={17} style={{ color: 'var(--wk-brand)', flexShrink: 0 }} />
          <span>
            <span style={{ display: 'block', fontSize: 15, fontWeight: 800 }}>Adopt Your Signature</span>
            <span style={{ display: 'block', fontSize: 12, fontWeight: 400, color: 'var(--muted)', marginTop: 2 }}>This becomes your legal signature on this document.</span>
          </span>
        </span>
      )}
      footer={(close) => (
        <>
          <span style={{ fontSize: 11, color: 'var(--muted)', flex: '1 1 240px' }}>By adopting, you agree this is the electronic equivalent of your handwritten signature.</span>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="secondary-btn" onClick={() => close()}>Cancel</button>
            <button className="primary-btn" onClick={adopt} disabled={!canAdopt || adopting}
              style={{ ...SIGN_GREEN, display: 'inline-flex', alignItems: 'center', gap: 6, opacity: canAdopt ? 1 : 0.55 }}>
              <CheckCircle size={14} /> Adopt &amp; Sign
            </button>
          </div>
        </>
      )}>
        <div>
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>{seg('type', 'Type', Type)}{seg('draw', 'Draw', PenTool)}</div>
          {tab === 'draw' ? (
            <>
              <div style={{ position: 'relative' }}>
                <canvas ref={canvasRef} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
                  style={{ width: '100%', height: SIG_H, border: '1.5px dashed var(--line)', borderRadius: 12, touchAction: 'none', cursor: 'crosshair', background: '#fff' }} />
                {!hasInk && <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9ca3af', fontSize: 13, pointerEvents: 'none' }}>Draw your signature with your mouse or finger</span>}
                <span style={{ position: 'absolute', left: 20, bottom: 26, right: 20, borderBottom: '1px solid #d1d5db', pointerEvents: 'none' }} />
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <button className="secondary-btn" onClick={() => { strokes.current.pop(); redraw(); }} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><RefreshCw size={12} /> Undo</button>
                <button className="secondary-btn" onClick={() => { strokes.current = []; redraw(); }} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Eraser size={12} /> Clear</button>
              </div>
            </>
          ) : (
            <>
              <input className="form-input" style={{ width: '100%', fontSize: 15 }} value={typed} onChange={e => setTyped(e.target.value)} placeholder="Type your full legal name" autoFocus />
              <div style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                {SIG_FONTS.map((ff, i) => (
                  <button key={i} onClick={() => setFont(i)}
                    style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderRadius: 12, cursor: 'pointer', textAlign: 'left', background: '#fff', border: font === i ? '2px solid var(--wk-brand)' : '1.5px solid var(--line)' }}>
                    <span style={{ width: 16, height: 16, borderRadius: '50%', border: font === i ? '5px solid var(--wk-brand)' : '2px solid var(--line)', flexShrink: 0, boxSizing: 'border-box' }} />
                    <span style={{ fontFamily: `${ff}, cursive`, fontSize: 26, color: '#111827', overflow: 'hidden', padding: '2px 10px', margin: '0 -10px', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{typed || 'Your name'}</span>{/* type-ok: a signature preview */}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
    </Modal>
  );
}

// ── Guided signing screen - progress, START/NEXT tab, yellow sign-here tabs ───
// Shared by the internal modal AND the public /sign/{token} page.
// ── ESIGN consumer disclosures (15 U.S.C. 7001(c)) ───────────────────────────
// These have to be AVAILABLE TO READ BEFORE the signer consents, not hidden in
// a tooltip: 7001(c) is the one part of US e-signature law that prescribes
// content (paper copy, withdrawal, scope, how to get copies, hardware/software
// requirements), and the Certificate of Completion states they were shown.
// The backend ships them with the signing payload so this panel and the
// certificate always quote the same version.
function ConsentDisclosures({ payload }) {
  const [open, setOpen] = useState(false);
  const items = payload.disclosures || [];
  if (!items.length) return null;
  return (
    <>
      <button type="button" onClick={(e) => { e.preventDefault(); setOpen(o => !o); }}
        style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--muted)', textDecoration: 'underline', cursor: 'pointer', whiteSpace: 'nowrap' }}>
        {open ? 'Hide disclosures' : 'Read disclosures'}
      </button>
      {open && (
        <div style={{ flexBasis: '100%', order: 9, marginTop: 4, border: '1px solid var(--line)', borderRadius: 10, background: 'var(--mist)', padding: '12px 14px', maxHeight: 260, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, marginBottom: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>Electronic Records and Signatures Disclosure</div>
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>Version {payload.consentVersion}</div>
          </div>
          {items.map(d => (
            <div key={d.heading} style={{ marginBottom: 9 }}>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 2 }}>{d.heading}</div>
              <div style={{ fontSize: 12, lineHeight: 1.55, color: 'var(--ink)' }}>{d.body}</div>
            </div>
          ))}
          <div style={{ fontSize: 12, lineHeight: 1.55, borderTop: '1px solid var(--line)', paddingTop: 8 }}>
            <b>By checking the box you confirm:</b> {payload.consentText}
          </div>
          <button type="button" onClick={() => window.print()}
            style={{ marginTop: 10, background: 'none', border: '1px solid var(--line)', borderRadius: 8, padding: '5px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
            Print or Save a Copy
          </button>
        </div>
      )}
    </>
  );
}

// ── Step 1 of signing: consent, on its own screen, before the document ──────
// Cal. Civ. Code 1633.5(b) is where this started - California will not treat an
// agreement to conduct business electronically as given if it is bundled into
// the transaction itself, and a checkbox beside the contract is exactly that
// bundling. The Nexus Sign review asked for the same ordering everywhere, so
// this is now the first screen of EVERY envelope, not just Californian ones.
// Declining is offered as plainly as accepting: the deal must not be
// conditioned on consenting.
//
// The server withholds the document until this posts, so the gate is not a
// convention the client could skip - there is simply nothing to render yet.
// That is also why the 7001(c)(1)(C)(ii) demonstration cannot be captured here:
// the format the signer can open is reported later, by the viewer that
// actually rendered it (see format_demonstrated in the sign call).
// On a phone (Neil, 12/10/2026, from DocuSign's phone screen: "look at how
// clear this is"): the first screen is short - who sent it and their note -
// and the agreement, the box and I Agree stand pinned at the foot, never two
// screens down. The disclosure opens from its link as a sheet; it still has to
// be read to its end before the box can be ticked, the same rule as here.
function ConsentGatePhone({ payload, busy, onAccept, onDecline }) {
  const [read, setRead] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [open, setOpen] = useState(false);
  const endRef = useRef(null);
  const items = payload.disclosures || [];
  const sender = payload.sender || null;
  useEffect(() => {
    if (!open || read) return undefined;
    const el = endRef.current;
    if (!el) return undefined;
    if (typeof IntersectionObserver === 'undefined') { setRead(true); return undefined; }
    const io = new IntersectionObserver((es) => { if (es.some(e => e.isIntersecting)) setRead(true); });
    io.observe(el);
    return () => io.disconnect();
  }, [open, read]);
  const link = { background: 'none', border: 0, padding: 0, font: 'inherit', color: 'inherit', textDecoration: 'underline', textUnderlineOffset: 2, cursor: 'pointer' };
  return (
    <div data-consent-phone style={{ padding: '6px 2px 0' }}>
      <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)' }}>Step 1 of 3 - Consent</div>
      <h2 style={{ fontSize: 24, fontWeight: 800, margin: '4px 0 14px', lineHeight: 1.2 }}>Review and Continue</h2>
      {payload.message && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>
            Message From {sender?.name || 'the Sender'}{sender?.entity ? `, ${sender.entity}` : ''}
          </div>
          <p style={{ fontSize: 15, lineHeight: 1.6, margin: 0, whiteSpace: 'pre-wrap' }}>{payload.message}</p>
        </div>
      )}
      <p style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: '0 0 18px', lineHeight: 1.55 }}>
        Electronic signing is a separate choice from agreeing to the document itself, and it is
        optional: you can sign on paper instead. Your choice does not change the terms of the
        agreement.
      </p>
      <div data-consent-actions style={{ position: 'sticky', bottom: 0, zIndex: 5, margin: '0 -8px', padding: '12px 10px calc(8px + env(safe-area-inset-bottom, 0px))', boxShadow: '0 -6px 16px rgba(0,0,0,0.06)',
        background: 'var(--card, #fff)', borderTop: '1px solid var(--line, #e5e7eb)' }}>
        <p style={{ fontSize: 14, lineHeight: 1.5, margin: '0 0 6px' }}>
          Please read the <button type="button" onClick={() => setOpen(true)} style={link}>Electronic Records and Signatures Disclosure</button>.
        </p>
        <label onClick={(e) => { if (!read) { e.preventDefault(); setOpen(true); } }}
          style={{ display: 'flex', gap: 12, alignItems: 'center', cursor: 'pointer', minHeight: 44 }}>
          <input type="checkbox" checked={agreed} disabled={!read} aria-describedby={read ? undefined : 'nx-consent-hint'}
            onChange={e => setAgreed(e.target.checked)}
            style={{ width: 22, height: 22, flexShrink: 0, accentColor: 'var(--wk-brand, #166534)' }} />
          <span style={{ fontSize: 15, lineHeight: 1.4, opacity: read ? 1 : 0.6 }}>
            I Agree to use electronic records and signatures.
          </span>
        </label>
        {!read && (
          <div id="nx-consent-hint" style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: '2px 0 0 34px' }}>
            Open the disclosure and read it to the end first.
          </div>
        )}
        <button className="primary-btn" disabled={!agreed || busy} onClick={onAccept}
          style={{ width: '100%', marginTop: 10, minHeight: 48, fontSize: 15, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, opacity: agreed && !busy ? 1 : 0.5 }}>
          {busy ? <Spinner size={15} /> : null}
          I Agree
        </button>
        <button type="button" onClick={onDecline}
          style={{ width: '100%', marginTop: 2, minHeight: 40, background: 'none', border: 0, color: 'var(--muted, #6b7280)', fontSize: 14, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
          I would rather sign on paper
        </button>
      </div>
      {open && (
        <Modal title="Electronic Records and Signatures Disclosure" zIndex={1450} onClose={() => setOpen(false)}
          footer={(close) => (
            <>
              <button className="secondary-btn" onClick={() => window.print()}>Print or Save a Copy</button>
              <button className="primary-btn" onClick={() => close()}>{read ? 'Done' : 'Close'}</button>
            </>
          )}>
          <div className="nx-fill" data-disclosure-sheet>
            <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)', marginBottom: 12 }}>Version {payload.consentVersion}</div>
            {items.map(d => (
              <div key={d.heading} style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 3 }}>{d.heading}</div>
                <div style={{ fontSize: 14, lineHeight: 1.6 }}>{d.body}</div>
              </div>
            ))}
            <div style={{ fontSize: 14, lineHeight: 1.6, borderTop: '1px solid var(--line, #e5e7eb)', paddingTop: 10 }}>
              <b>Consent:</b> {payload.consentText}
            </div>
            <div ref={endRef} data-disclosure-end style={{ height: 1 }} />
            {read && <div style={{ fontSize: 13, color: 'hsl(var(--color-green))', fontWeight: 600, marginTop: 10 }}>You have read the disclosure. Close it to agree.</div>}
          </div>
        </Modal>
      )}
    </div>
  );
}

function ConsentGate({ payload, busy, onAccept, onDecline }) {
  const narrow = useIsMobile('(max-width: 720px)');
  if (narrow) return <ConsentGatePhone payload={payload} busy={busy} onAccept={onAccept} onDecline={onDecline} />;
  return <ConsentGateWide payload={payload} busy={busy} onAccept={onAccept} onDecline={onDecline} />;
}

function ConsentGateWide({ payload, busy, onAccept, onDecline }) {
  const [read, setRead] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const items = payload.disclosures || [];
  const scrollRef = useRef(null);

  // "Read" means the disclosure was actually scrolled to the end - not that a
  // box was ticked next to a collapsed panel.
  const onScroll = () => {
    const el = scrollRef.current;
    if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 24) setRead(true);
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (el && el.scrollHeight <= el.clientHeight + 4) setRead(true);   // short enough to be fully visible
  }, [items.length]);

  return (
    <div style={{ maxWidth: 680, margin: '0 auto', padding: '18px 4px' }}>
      <div style={{ background: 'var(--card, #fff)', border: '1px solid var(--line, #e5e7eb)', borderRadius: 14, overflow: 'hidden' }}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--line, #e5e7eb)' }}>
          <StepRail current={1} />
          <h2 style={{ fontSize: 18, fontWeight: 800, margin: '10px 0 4px' }}>Before You Sign</h2>
          <p style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: 0, lineHeight: 1.55 }}>
            Electronic signing is a separate choice from agreeing to the document itself. Please
            read the disclosure below carefully.
          </p>
          <p style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: '8px 0 0', lineHeight: 1.55 }}>
            Choosing electronic signing is optional. If you prefer to sign on paper, you can
            decline electronic signing and contact the sender to arrange an alternative. Your
            choice of signing method does not change the terms of the underlying agreement.
          </p>
        </div>

        <div ref={scrollRef} onScroll={onScroll}
          style={{ padding: '16px 22px', maxHeight: 340, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, marginBottom: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>Electronic Records and Signatures Disclosure</div>
            <div style={{ fontSize: 11, color: 'var(--muted, #6b7280)' }}>Version {payload.consentVersion}</div>
          </div>
          {items.map(d => (
            <div key={d.heading} style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 3 }}>{d.heading}</div>
              <div style={{ fontSize: 12, lineHeight: 1.6 }}>{d.body}</div>
            </div>
          ))}
          <div style={{ fontSize: 12, lineHeight: 1.6, borderTop: '1px solid var(--line, #e5e7eb)', paddingTop: 10 }}>
            <b>Consent:</b> {payload.consentText}
          </div>
        </div>

        <div style={{ padding: '14px 22px', borderTop: '1px solid var(--line, #e5e7eb)', background: 'var(--mist, #f6f7f9)' }}>
          <label style={{ display: 'flex', gap: 9, alignItems: 'flex-start', cursor: read ? 'pointer' : 'not-allowed', opacity: read ? 1 : 0.55 }}>
            <input type="checkbox" checked={agreed} disabled={!read}
              onChange={e => setAgreed(e.target.checked)}
              style={{ width: 15, height: 15, marginTop: 1, flexShrink: 0, accentColor: 'var(--wk-brand, #166534)' }} />
            <span style={{ fontSize: 13, lineHeight: 1.5 }}>
              I Agree to use electronic records and signatures for this document.
            </span>
          </label>
          {!read && (
            <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)', marginTop: 8, marginLeft: 24 }}>
              Scroll to the end of the disclosure to continue.
            </div>
          )}
          {/* Electronic signing is the primary path; paper stays available but
              must not compete with it visually (review section 12). */}
          <div style={{ display: 'flex', gap: 14, marginTop: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <button className="primary-btn" disabled={!agreed || busy} onClick={onAccept}
              style={{ opacity: agreed && !busy ? 1 : 0.5, fontSize: 13, padding: '11px 26px', display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              {busy ? <Spinner size={14} /> : null}
              I Agree
            </button>
            <button onClick={onDecline}
              style={{ background: 'none', border: 'none', padding: 0, color: 'var(--muted, #6b7280)', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif', textDecoration: 'underline' }}>
              I would rather sign on paper
            </button>
          </div>
          <div style={{ fontSize: 11, color: 'var(--muted, #6b7280)', marginTop: 10 }}>
            You can withdraw this agreement at any time before you sign - see the disclosure above.
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Where the signer is, in three steps ─────────────────────────────────────
// Shown on the gates, not on the document: once someone is filling fields the
// progress that matters is how many fields are left, and two competing
// progress indicators is one too many.
const STEPS = ['Consent', 'Verify', 'Review & Sign'];

function StepRail({ current }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      {STEPS.map((label, i) => {
        const n = i + 1;
        const done = n < current, active = n === current;
        return (
          <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: active ? 800 : 600,
              color: active ? 'var(--ink, #111827)' : 'var(--muted, #6b7280)' }}>
              <span style={{ width: 18, height: 18, borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 11, fontWeight: 800, background: done ? 'hsl(142,60%,35%)' : active ? '#14532d' : 'var(--line, #e5e7eb)',
                color: done || active ? '#fff' : 'var(--muted, #6b7280)' }}>
                {done ? <Check size={11} /> : n}
              </span>
              {label}
            </span>
            {n < STEPS.length && <span style={{ width: 18, height: 1, background: 'var(--line, #e5e7eb)' }} />}
          </span>
        );
      })}
    </div>
  );
}

// ── Step 2 of signing: the one-time code ────────────────────────────────────
// Mandatory for every signature (review section 5). The link arrives by email,
// so an emailed code is a weaker second factor than a texted one - which is
// exactly why the sender can put a phone number on a recipient and why the
// channel actually used is named on the certificate rather than glossed.
function OtpGate({ payload, busy, onRequest, onVerify, error, resumed = false }) {
  const narrow = useIsMobile('(max-width: 720px)');
  const channels = payload.otpChannels || [];
  const [channel, setChannel] = useState(channels[0]?.channel || 'email');
  // { channel, masked } once a code is out. Back from the mail app on the same
  // tab it is still out; anywhere else I Already Have a Code opens the box.
  const [sent, setSent] = useState(() => {
    const kept = recallCodeSent(`sign:${payload.partyId}`);
    return kept ? { channel: kept.channel, masked: kept.to } : null;
  });
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const t = setTimeout(() => setCooldown(c => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const send = async (ch) => {
    const got = await onRequest(ch);
    if (got) { setSent(got); setCooldown(30); setCode(''); rememberCodeSent(`sign:${payload.partyId}`, { channel: got.channel, to: got.masked }); }
  };

  const chLabel = (c) => (c === 'sms' ? 'Text message' : 'Email');

  return (
    <div data-otp-gate data-resumed={resumed ? '' : undefined} style={{ maxWidth: 520, margin: '0 auto', padding: narrow ? '6px 2px' : '18px 4px' }}>
      <div style={narrow ? {} : { background: 'var(--card, #fff)', border: '1px solid var(--line, #e5e7eb)', borderRadius: 14, overflow: 'hidden' }}>
        <div style={{ padding: narrow ? '0 0 16px' : '18px 22px', borderBottom: '1px solid var(--line, #e5e7eb)' }}>
          {resumed
            ? <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)' }}>For your security</div>
            : narrow ? <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)' }}>Step 2 of 3 - Verify</div> : <StepRail current={2} />}
          <h2 style={{ fontSize: narrow ? 24 : 18, fontWeight: 800, margin: narrow ? '4px 0 8px' : '10px 0 4px', lineHeight: 1.2 }}>
            {resumed ? 'Your Session Timed Out' : "Verify It's You"}
          </h2>
          <p style={{ fontSize: narrow ? 15 : 13, color: resumed ? 'var(--ink, #111827)' : 'var(--muted, #6b7280)', margin: 0, lineHeight: 1.55 }}>
            {resumed
              ? 'A verified code lets you sign for 30 minutes, and that time has passed. Send a new code to pick up where you left off - what you filled in is still here.'
              : 'We send a single-use code before showing you the document. This is recorded on the signing certificate as part of how your signature was verified.'}
          </p>
        </div>
        <div style={{ padding: narrow ? '16px 0' : '18px 22px' }}>
          {!sent ? (
            <>
              {channels.length > 1 && (
                <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap' }}>
                  {channels.map(c => (
                    <label key={c.channel} style={{ display: 'flex', alignItems: 'center', gap: 9, flex: '1 1 190px', cursor: 'pointer',
                      border: `1.5px solid ${channel === c.channel ? 'var(--wk-brand, #166534)' : 'var(--line, #e5e7eb)'}`,
                      background: channel === c.channel ? 'rgba(22,101,52,0.06)' : 'transparent',
                      borderRadius: 10, padding: '11px 13px' }}>
                      <input type="radio" name="otp-channel" checked={channel === c.channel}
                        onChange={() => setChannel(c.channel)}
                        style={{ width: 15, height: 15, accentColor: 'var(--wk-brand, #166534)' }} />
                      <span>
                        <span style={{ display: 'block', fontSize: 13, fontWeight: 700 }}>{chLabel(c.channel)}</span>
                        <span style={{ display: 'block', fontSize: 12, color: 'var(--muted, #6b7280)' }}>{c.masked}</span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {channels.length === 1 && (
                <p style={{ fontSize: 13, margin: '0 0 16px' }}>
                  We'll send your code to <b>{channels[0].masked}</b>.
                </p>
              )}
              <button className="primary-btn" disabled={busy} onClick={() => send(channel)}
                style={{ fontSize: narrow ? 15 : 13, padding: '11px 26px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7, opacity: busy ? 0.6 : 1,
                  ...(narrow ? { width: '100%', minHeight: 48 } : {}) }}>
                {busy ? <Spinner size={14} /> : <Send size={14} />}
                {resumed ? 'Send a New Code' : 'Send Code'}
              </button>
              {!resumed && (
                <button type="button" onClick={() => setSent({ channel, masked: '' })}
                  style={{ display: 'block', background: 'none', border: 'none', padding: '12px 0', margin: narrow ? '4px auto 0' : '4px 0 0', fontSize: 13, fontWeight: 600,
                    color: 'var(--muted, #6b7280)', cursor: 'pointer', fontFamily: 'Inter,sans-serif', textDecoration: 'underline' }}>
                  I Already Have a Code
                </button>
              )}
            </>
          ) : (
            <form onSubmit={e => { e.preventDefault(); if (code.trim().length === 6) onVerify(code.trim()); }}>
              <p style={{ fontSize: 13, margin: '0 0 14px', lineHeight: 1.6 }}>
                {sent.masked ? <>We sent a 6-digit code to <b>{sent.masked}</b>. It expires in 10 minutes.</>
                  : 'Enter the 6-digit code we last sent you. A code works for 10 minutes, and a new one replaces it.'}
              </p>
              <input autoFocus inputMode="numeric" autoComplete="one-time-code"
                value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                style={{ width: narrow ? '100%' : 200, textAlign: 'center', fontSize: 24, fontWeight: 700, letterSpacing: 10,
                  padding: '12px 10px', borderRadius: 10, border: '1.5px solid var(--line, #d1d5db)',
                  fontFamily: 'Inter,sans-serif', background: 'var(--card, #fff)', color: 'var(--ink, #111827)' }} />
              {error && (
                <p style={{ fontSize: 13, color: 'hsl(350,65%,48%)', margin: '10px 0 0', fontWeight: 600 }}>{error}</p>
              )}
              <div style={{ display: 'flex', gap: 14, alignItems: 'center', marginTop: 16, flexWrap: 'wrap' }}>
                <button type="submit" className="primary-btn" disabled={code.length !== 6 || busy}
                  style={{ fontSize: narrow ? 15 : 13, padding: '11px 26px', opacity: code.length === 6 && !busy ? 1 : 0.5, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                    ...(narrow ? { width: '100%', minHeight: 48 } : {}) }}>
                  {busy ? <Spinner size={14} /> : <ShieldCheck size={14} />}
                  Verify &amp; Continue
                </button>
                <button type="button" disabled={cooldown > 0 || busy} onClick={() => send(sent.channel || channel)}
                  style={{ background: 'none', border: 'none', padding: 0, fontSize: 13, fontWeight: 600,
                    color: 'var(--muted, #6b7280)', cursor: cooldown > 0 ? 'default' : 'pointer',
                    fontFamily: 'Inter,sans-serif', textDecoration: cooldown > 0 ? 'none' : 'underline' }}>
                  {cooldown > 0 ? `Resend in ${cooldown}s` : 'Send a new code'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

// ── The two gates, driven by what the server says is outstanding ────────────
// `payload.gate` is authoritative: the document URLs are simply absent until it
// is empty, so this component cannot be bypassed by a client that ignores it.
export function SigningGate({ payload, gateApi, onCleared, onDecline, resumed = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (fn) => {
    setBusy(true); setError('');
    try { return await fn(); }
    catch (e) { setError(e.message || 'Something went wrong'); return null; }
    finally { setBusy(false); }
  };

  if (payload.gate === 'otp') {
    return (
      <OtpGate payload={payload} busy={busy} error={error} resumed={resumed}
        onRequest={(channel) => run(() => gateApi.otpRequest(channel))}
        onVerify={(code) => run(async () => { await gateApi.otpVerify(code); forgetCodeSent(`sign:${payload.partyId}`); onCleared(); })} />
    );
  }
  return (
    <>
      {error && (
        <div style={{ maxWidth: 680, margin: '0 auto 12px', padding: '10px 14px', borderRadius: 10,
          background: 'hsla(350,65%,48%,0.08)', color: 'hsl(350,65%,48%)', fontSize: 13, fontWeight: 600 }}>
          {error}
        </div>
      )}
      <ConsentGate payload={payload} busy={busy} onDecline={onDecline}
        onAccept={() => run(async () => { await gateApi.consent(); onCleared(); })} />
    </>
  );
}


// ── Upload field ────────────────────────────────────────────────────────────
// A signer attaching evidence - an insurance certificate, a voided check - at
// a field the sender placed. Three ways in, because this is the one field an
// external signer is most likely to be filling on a phone: the picker, a drop,
// and Ctrl+V (the house rule for every image-upload widget in Nexus - see
// imageFromPaste in InventoryManagement.jsx). Paste is bound while the field
// has focus, so two upload fields on one page cannot both claim the clipboard.
// -- Envelope history --------------------------------------------------------
// Neil, Sep 16, on DocuSign's equivalent: "This is actually excellent ... you
// need to get this exactly right." What makes it right is that it reads as a
// story - created, sent, received, verified, opened, opened again, signed -
// rather than a status word. The server already keeps every one of those as an
// append-only event; this just tells it back in order.
function HistoryPanel({ loadHistory, onClose, zIndex = 1450 }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    loadHistory()
      .then(d => { if (live) setRows(d.events || []); })
      .catch(e => { if (live) setError(e.message || 'Could not load the history.'); });
    return () => { live = false; };
  }, [loadHistory]);

  return (
    <Modal zIndex={zIndex} onClose={onClose}
      title={(
        <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Clock size={17} style={{ color: 'var(--pine)', flexShrink: 0 }} /> History
        </span>
      )}
      footer={(close) => <button className="secondary-btn" onClick={() => close()}>Close</button>}>
        <div>
          {error ? (
            <p style={{ fontSize: 13, color: 'hsl(var(--color-red))', margin: '14px 0' }}>{error}</p>
          ) : !rows ? (
            <div style={{ padding: '26px 0', textAlign: 'center', color: 'var(--muted)' }}>
              <Spinner size="inline" />
              <LoadingState compact label="Loading history…" />
            </div>
          ) : !rows.length ? (
            <p style={{ fontSize: 13, color: 'var(--muted)', margin: '14px 0' }}>Nothing recorded yet.</p>
          ) : (
            <ol style={{ listStyle: 'none', margin: '12px 0 0', padding: 0 }}>
              {rows.map((r, i) => (
                <li key={i} style={{ display: 'grid', gridTemplateColumns: '14px 1fr', gap: 12, paddingBottom: 14 }}>
                  <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                    <span style={{ width: 9, height: 9, borderRadius: '50%', marginTop: 5, flexShrink: 0,
                      background: r.you ? 'var(--pine, #166534)' : 'var(--line)' }} />
                    {i < rows.length - 1 && <span style={{ flex: 1, width: 1, background: 'var(--line)', marginTop: 3 }} />}
                  </span>
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 8px', alignItems: 'baseline' }}>
                      <b style={{ fontSize: 13, fontWeight: 700 }}>{r.label}</b>
                      {r.you && (
                        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--pine, #166534)' }}>You</span>
                      )}
                      <span style={{ fontSize: 12, color: 'var(--muted)', marginLeft: 'auto', whiteSpace: 'nowrap' }}>
                        {formatDateTime(r.at)}
                      </span>
                    </span>
                    {r.actor && (
                      <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 1 }}>{r.actor}</span>
                    )}
                    {r.detail && (
                      <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.5 }}>
                        {r.detail}
                      </span>
                    )}
                    {(r.ip || r.device) && (
                      <span style={{ display: 'block', fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                        {[r.ip, r.device].filter(Boolean).join(' \u00b7 ')}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
    </Modal>
  );
}

// A box belonging to ANOTHER party, drawn over the document. Filled or signed
// by them, it shows what they put there, read-only and tinted; still empty, it
// stays a faint placeholder carrying their name.
// Exported for its test: a sensitive value (SSN, bank account) another party
// filled arrives masked from the server and is shown exactly as given.
export function OtherPartyField({ field: f, style, payload }) {
  const who = (payload.parties || []).find(p => p.roleKey === f.role);
  const signed = (payload.signedByRole || {})[f.role];
  const filled = payload.filledByOthers || {};
  const tint = { ...style, border: '1px solid rgba(21,128,61,0.28)', background: 'rgba(16,185,129,0.07)',
    borderRadius: 4, color: '#374151', display: 'flex', alignItems: 'center', overflow: 'hidden' };
  const label = (text, extra = {}) => (
    <span style={{ ...tint, padding: '0 5px', fontSize: 11, whiteSpace: 'nowrap', ...extra }}
      title={`${who?.name || 'Another signer'}${f.sensitive ? ' - shown masked' : ''}`}>{text}</span>
  );

  if (f.type === 'sign' || f.type === 'initials') {
    if (!signed) return <span style={{ ...style, border: '1px dashed #d1d5db', borderRadius: 4, background: 'rgba(0,0,0,0.03)' }} title={`Awaiting ${who?.name || 'the other signer'}`} />;
    if (f.type === 'initials') {
      return label(initialsOf(signed.name), { justifyContent: 'center', fontFamily: '"Segoe Script",cursive', fontSize: 12 });
    }
    return signed.signatureKind === 'drawn' && String(signed.signatureData || '').startsWith('data:image')
      ? <span style={tint}><img src={signed.signatureData} alt={`${signed.name} signature`}
          style={{ width: '100%', height: '100%', objectFit: 'contain' }} /></span>
      : label(signed.signatureData || signed.name, { fontFamily: '"Segoe Script",cursive', fontSize: 13, justifyContent: 'center' });
  }
  if (f.type === 'date') {
    return signed?.signedAt
      ? label(formatDate(signed.signedAt))
      : <span style={{ ...style, border: '1px dashed #d1d5db', borderRadius: 4, background: 'rgba(0,0,0,0.03)' }} title="Date signed" />;
  }
  if (f.type === 'name') return label(who?.name || '');
  const val = filled[f.id];
  if (f.type === 'check') {
    return label(val ? '✓' : '☐', { justifyContent: 'center', fontSize: 12, fontWeight: 700 });
  }
  if (val === undefined || val === null || String(val).trim() === '') {
    return <span style={{ ...style, border: '1px dashed #d1d5db', borderRadius: 4, background: 'rgba(0,0,0,0.03)' }}
      title={`${f.type} - ${who?.name || 'other signer'}`} />;
  }
  return label(String(val), { whiteSpace: 'normal', lineHeight: 1.25 });
}

function UploadField({ field, style, innerRef, record, busy, disabled, error,
                      accept, hint, onFile }) {
  const inputRef = useRef(null);
  const [over, setOver] = useState(false);
  const boxRef = useRef(null);

  const onPaste = (e) => {
    const file = [...(e.clipboardData?.files || [])][0]
      || [...(e.clipboardData?.items || [])]
        .filter(i => i.kind === 'file').map(i => i.getAsFile())[0];
    if (file) { e.preventDefault(); onFile(file); }
  };

  const done = !!record;
  const border = error ? 'hsl(var(--color-red))' : done ? '#10b981' : '#fbbf24';
  const bg = error ? 'rgba(220,38,38,0.08)'
    : done ? 'rgba(16,185,129,0.08)' : over ? 'rgba(251,191,36,0.4)' : 'rgba(251,191,36,0.22)';

  return (
    <div ref={el => { boxRef.current = el; innerRef?.(el); }}
      tabIndex={disabled ? -1 : 0}
      onPaste={onPaste}
      onDragOver={e => { e.preventDefault(); if (!disabled) setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={e => {
        e.preventDefault(); setOver(false);
        const file = e.dataTransfer?.files?.[0];
        if (file && !disabled) onFile(file);
      }}
      onClick={() => !disabled && !busy && inputRef.current?.click()}
      title={done ? `${record.name} - click to replace`
        : `Attach a file${hint ? ` (${hint})` : ''}. You can also drop one here or press Ctrl+V.`}
      style={{
        ...style, border: `1.5px dashed ${border}`, background: bg, borderRadius: 6,
        display: 'flex', alignItems: 'center', gap: 5, padding: '0 6px', overflow: 'hidden',
        cursor: disabled ? 'default' : 'pointer', fontFamily: 'Inter,sans-serif',
        fontSize: 11, fontWeight: 700, color: done ? '#065f46' : 'var(--dk-amber-ink, #78350f)',
      }}>
      <input ref={inputRef} type="file" accept={accept} style={{ display: 'none' }}
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f); }} />
      {busy ? <Spinner size={11} style={{ flexShrink: 0 }} />
        : done ? <Check size={11} style={{ flexShrink: 0 }} />
          : <Paperclip size={11} style={{ flexShrink: 0 }} />}
      <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {busy ? 'Uploading…' : done ? record.name : (field.label || 'Attach a file')}
      </span>
    </div>
  );
}

// `layer` lifts every popup this screen opens (the signature pad, Decline,
// Sign on Paper, History) by that much. A host that shows the screen in its
// own high layer must pass it: Workday's time sheet signing sits at z 4000
// and the pad (1400) opened BEHIND it - "I click Sign and nothing happens"
// (Miranda, 11/04/2026).
// A packet page drawn as a form still counts toward the page numbers after it.
function CountPages({ pages, onCount }) {
  useEffect(() => { onCount(pages); }, [pages]);   // eslint-disable-line react-hooks/exhaustive-deps -- a new function each render
  return null;
}

export function SigningDoc({ layer = 0, ...props }) {
  // `layer` lifts EVERY popup this screen opens - the consent disclosure, the
  // pad, Decline, Paper, History, More - through the shared Modal's LayerLift,
  // never by each popup adding the number itself. Each popup carrying its own
  // "+ layer" is how the phone consent sheet (12/10) was left at z 1450 under
  // Workday's z 4000 screen and nobody could tick I Agree (12/16/2026).
  const outer = useContext(LayerLift);
  return <LayerLift.Provider value={Math.max(layer, outer)}><SigningDocBody {...props} /></LayerLift.Provider>;
}

function SigningDocBody({ payload, busy, onSubmit, onAct, onDecline, gateApi, onCleared, uploadApi, paperApi, historyApi, copyApi, onReportBreak, saveApi, fieldError = null, finishSlot = null, about = null, detailsForm = null }) {
  // Phone widths: the action bar's one row of controls does not fit, and the
  // signer should never have to scroll back up to finish (Sagar, Sep 22 2026).
  const narrow = useIsMobile('(max-width: 720px)');
  // Seeded from the server for a party who has already signed: View on the
  // completion mail re-opens this same screen, and it has to show the document
  // as they signed it, not empty boxes (Sagar, Sep 22 2026).
  const [sig, setSig] = useState(payload.mySignature
    ? { kind: payload.mySignature.kind, data: payload.mySignature.data }
    : null);
  // Each signature block is signed on its own (Pranshu, 12/24/2026: one click
  // used to sign every block at once, the last page's too): the first opens
  // the pad, every other one takes a click of its own and gets the same signature.
  const [padFor, setPadFor] = useState('');            // the block the pad is open for
  const [signedBoxes, setSignedBoxes] = useState({});
  const signedHere = (id) => !!sig && (!!payload.mySignature || !!signedBoxes[id]);
  // Consent is no longer a checkbox beside the contract - it is step 1, taken
  // on its own screen and recorded server-side before the document is sent to
  // this browser. By the time anything below renders, it is an accomplished
  // fact, which is why this reads the timestamp instead of holding state.
  const consent = !!payload.consentAt;
  const needsGate = !!payload.gate;
  // Session timed out (Neil, 12/10/2026, after DocuSign's "Your session has
  // timed out"): a verified code authorizes signing for 30 minutes. When that
  // time passes - checked every half minute and whenever the phone comes back
  // to this tab - the screen asks the server again, which answers with the
  // code step; the signer sends a new code right there and comes back to the
  // document with everything they filled in still in place (this component
  // stays mounted through the gate, so its state does). Once per deadline, so
  // a phone whose clock runs fast asks once, not every 30 seconds.
  const [sawDoc, setSawDoc] = useState(!needsGate);
  if (!needsGate && !sawDoc) setSawDoc(true);
  const clearedRef = useRef(onCleared);
  useEffect(() => { clearedRef.current = onCleared; }, [onCleared]);
  const askedFor = useRef('');
  useEffect(() => {
    const until = Date.parse(payload.verifiedUntil || '');
    if (!payload.myTurn || needsGate || !until) return undefined;
    const check = () => {
      if (Date.now() < until || askedFor.current === payload.verifiedUntil) return;
      askedFor.current = payload.verifiedUntil;
      clearedRef.current?.();
    };
    const t = setInterval(check, 30000);
    const onVis = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('focus', onVis); };
  }, [payload.verifiedUntil, payload.myTurn, needsGate]);
  // What the signer's browser actually rendered, reported to the server as the
  // 7001(c)(1)(C)(ii) demonstration - never assumed, so a template-bodied
  // envelope reports HTML and a PDF one reports PDF.
  const formatDemonstrated = payload.source === 'template'
    ? 'html_rendered_in_session' : 'pdf_rendered_in_session';
  // Pages this session actually displayed. Reported verbatim to the server; a
  // partial count is recorded as a partial count, never rounded up.
  const seenPages = useRef(new Set());
  const [pagesTotal, setPagesTotal] = useState(0);
  const notePageSeen = useCallback((index, total) => {
    seenPages.current.add(index);
    setPagesTotal(t => (total > t ? total : t));
  }, []);
  // A federal form's text box may arrive prefilled by the server (`value`:
  // the first day of employment, the employer block - 11/02/2026); it is the
  // initial value, and the signer may still change it.
  const seedValues = (pl) => {
    const v = { ...(pl.myValues || {}) };
    for (const f of (pl.fields || [])) if (f.type === 'text' && f.value != null && f.value !== '' && (v[f.id] == null || v[f.id] === '')) v[f.id] = String(f.value);
    return v;
  };
  const [values, setValues] = useState(() => seedValues(payload));
  // Saved answers and prefilled boxes arrive only once the gates are cleared,
  // when this screen is already up. What was typed here since always wins.
  const [seededFrom, setSeededFrom] = useState(payload);
  if (seededFrom !== payload) { setSeededFrom(payload); setValues(v => ({ ...seedValues(payload), ...v })); }
  // A private answer from an earlier visit: only its mask comes back, until
  // the signer types a new one.
  const savedMask = (id) => (values[id] === undefined ? payload.savedMasks?.[id] || '' : '');
  const progress = useSignProgress({ values, save: payload.myTurn && !needsGate ? saveApi : null });
  // Upload fields, keyed by field id. Seeded from the server so a signer who
  // comes back to the link sees what they already attached rather than an
  // empty box they would dutifully fill again; the server row is the truth,
  // this is just what is on screen.
  const [uploads, setUploads] = useState(
    () => Object.fromEntries((payload.uploads || []).map(u => [u.fieldId, u])));
  const [uploading, setUploading] = useState('');    // field id currently in flight
  const [uploadErr, setUploadErr] = useState(null);  // { fieldId, message }
  useEffect(() => {
    setUploads(Object.fromEntries((payload.uploads || []).map(u => [u.fieldId, u])));
  }, [payload.uploads]);

  const limit = payload.uploadLimit || {};
  // One place that takes a File and puts it on a field. Everything that can
  // produce a file - the picker, a drop, Ctrl+V - funnels through here so the
  // size check, the busy state and the error message cannot drift apart.
  const takeFile = async (fieldId, file) => {
    if (!file || !uploadApi) return;
    setUploadErr(null);
    if (limit.maxBytes && file.size > limit.maxBytes) {
      setUploadErr({ fieldId, message: `That file is ${(file.size / 1048576).toFixed(1)} MB. `
        + `Please upload something under ${Math.round(limit.maxBytes / 1048576)} MB.` });
      return;
    }
    setUploading(fieldId);
    try {
      const rec = await uploadApi(fieldId, file);
      setUploads(u => ({ ...u, [fieldId]: rec }));
    } catch (e) {
      setUploadErr({ fieldId, message: e.message || 'That file could not be uploaded.' });
    }
    setUploading('');
  };

  // Document viewer controls. Neil, Sep 16: zoom in, zoom out, download, print
  // and seeing every page are "super important" on the signer's side - an
  // external signer is reading a contract, often on a laptop screen at 100%.
  const [zoom, setZoom] = useState(1);
  // A phone opens at the page's full width and goes up to 300% for someone
  // who needs the words bigger; a computer keeps its 60% - 200%.
  const zoomMin = narrow ? 1 : 0.6;
  const zoomMax = narrow ? 3 : 2;
  const touch = useIsMobile('(pointer: coarse)');
  const { pinchRef, pinchStyle } = usePinchZoom({ zoom, setZoom, min: zoomMin, max: zoomMax, enabled: touch });
  // Pages of each document once it is drawn, so a packet counts as one run.
  const [pageCounts, setPageCounts] = useState({});
  const countPages = (i) => (n) => setPageCounts(c => ({ ...c, [i]: n }));
  // Download and Print both want the same bytes: the document itself, without
  // the Certificate of Completion (that one is behind Download Signed Copy).
  // Fetched through copyApi rather than pointed at with an <a href>, because
  // the link needs the access code in a header, and because the server-built
  // URL can be relative - which is how "Download a copy to read or print"
  // came back as a blank .htm from the SPA origin (Sagar, Sep 22 2026).
  const [copyBusy, setCopyBusy] = useState('');
  const [copyErr, setCopyErr] = useState('');
  // `tab`: one opened in the tap, for a browser that opens none later.
  const withCopy = async (what, run, tab = null) => {
    setCopyBusy(what);
    setCopyErr('');
    try {
      if (!copyApi) {                       // internal viewer: no public copy link
        const target = payload.copyUrl || payload.pdfUrl;
        if (tab && target) tab.go(target);
        else if (target) window.open(target, '_blank', 'noopener');
        else tab?.close();
        return;
      }
      const url = URL.createObjectURL(await copyApi());
      try { await run(url); } finally { setTimeout(() => URL.revokeObjectURL(url), tab ? 600000 : 60000); }
    } catch (e) {
      tab?.close();
      setCopyErr(e.message || 'That did not work - try again in a moment.');
    } finally {
      // finally, not a trailing statement: the no-blob path above RETURNS, and
      // without this the internal viewer's Print button sat on "Preparing…"
      // for ever (Sagar, Sep 22 2026).
      setCopyBusy('');
    }
  };
  const downloadDoc = () => withCopy('download', (url) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(payload.title || 'document').replace(/[^\w .-]/g, '')}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  // A blob URL is same-origin, so this really can open the print dialog -
  // an <a> to the storage URL could only ever open a tab and hope.
  // A phone prints no framed PDF (lib/printPdf.js): it opens in a tab of its
  // own, where the phone's Print and Share are.
  const printDoc = () => {
    if (!isTouchScreen()) return withCopy('print', printInFrame);
    const tab = openTabNow();
    return withCopy('print', (url) => tab.go(url, `${(payload.title || 'document').replace(/[^\w .-]/g, '')}.pdf`), tab);
  };
  const printInFrame = (url) => new Promise((done) => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    frame.src = url;
    frame.onload = () => {
      try { frame.contentWindow.focus(); frame.contentWindow.print(); }
      catch { window.open(url, '_blank', 'noopener'); }
      setTimeout(() => frame.remove(), 60000);
      done();
    };
    document.body.appendChild(frame);
  });

  const [listOpen, setListOpen] = useState(false);   // outstanding-fields popover
  const listBtnRef = useRef(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  // Declining is itself a consequential, one-way action - the close question's
  // Save Changes never declines: it keeps the typed reason for next time and
  // closes (Discard clears it); the popup's own primary "Decline" button is the
  // deliberate way to actually submit it.
  const declineDirty = !!declineReason.trim();
  const fieldRefs = useRef({});
  const myRole = payload.myRole;
  // What the other parties have already put in - read-only here, but shown:
  // this signer is agreeing to the document as it stands (Sagar, Sep 22 2026).
  const othersFilled = payload.filledByOthers || {};
  const othersSigned = payload.signedByRole || {};
  const isTemplate = payload.source === 'template';
  // A 422 from the sign POST names ONE field and a sentence (federal forms,
  // Neil 11/02/2026 - a bad SSN or routing number): it shows under that
  // field, the page scrolls to it, and it clears once the signer changes it.
  // `dismissed` is the one the signer has typed over; a fresh 422 is a new
  // object from the parent, so it shows again.
  const [dismissed, setDismissed] = useState(null);
  const fieldErr = fieldError?.field && fieldError !== dismissed ? fieldError : null;
  useEffect(() => {
    if (!fieldError?.field) return;
    const el = fieldRefs.current[fieldError.field];
    el?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'center' });
    el?.focus?.({ preventScroll: true });
  }, [fieldError]);
  const setVal = (k, v) => { progress.touch(); setValues(p => ({ ...p, [k]: v })); if (fieldErr && fieldErr.field === k) setDismissed(fieldErr); };

  // Every actionable field of mine, in document order, with a completion check.
  const ACTIONABLE = ['sign', 'check', 'text', 'dropdown', 'radio', 'upload'];
  // What a field is CALLED when it is listed as outstanding. A signer chasing
  // the last empty box on page 5 needs a name for it, not "field 7".
  const taskName = (t) => t.label?.trim()
    || ({ sign: 'Signature', check: 'Checkbox', text: 'Text field',
          dropdown: 'Selection', radio: 'Selection', upload: 'File upload' }[t.type] || 'Field');

  const tasks = useMemo(() => {
    const out = [];
    // The placer marks each field required or optional; that flag is carried
    // on the envelope and is what decides whether Finish may proceed. It used
    // to be ignored entirely - every text field was treated as optional, so a
    // mandatory one could be left blank and the document signed anyway. Older
    // envelopes have no flag, and default to required, which is how the placer
    // creates them.
    const push = (f, page, doc = -1) => {
      if (!ACTIONABLE.includes(f.type)) return;
      out.push({ id: f.id, type: f.type, label: f.label || '',
                 required: f.type === 'sign' || f.required !== false, page, doc, y: f.y || 0, x: f.x || 0 });
    };
    if (isTemplate) {
      (payload.body || []).forEach((para, pi) => {
        for (const m of String(para).matchAll(FIELD_RE)) {
          const [, type, , label = ''] = m;
          const role = m[2];
          if (role !== myRole) continue;
          // The [[token]] syntax has no way to mark a field optional, so an
          // authored signature or checkbox is required and authored text is
          // not - unchanged behavior, now stated rather than implied.
          if (type === 'sign') out.push({ id: `sig-${pi}-${m.index}`, type: 'sign', required: true });
          else if (type === 'check') out.push({ id: `check:${label}`, type: 'check', label, required: true });
          else if (type === 'text') out.push({ id: `text:${label}`, type: 'text', label, required: false });
        }
      });
    } else {
      (payload.fields || []).filter(f => f.role === myRole).forEach(f => push(f, f.page));
    }
    // Packet documents (template attachments) carry their own fields
    (payload.documents || []).forEach((d, di) => {
      (d.fields || []).filter(f => f.role === myRole)
        .forEach(f => push(f, f.page, di));
    });
    // Down the page, whatever order the sender placed them in. Boxes on one
    // line (within about 1.5% of the page) read left to right.
    const line = (t) => Math.round((t.y ?? 0) * 66);
    if (!isTemplate || out.some(t => t.doc >= 0)) {
      out.sort((a, b) => (a.doc ?? -1) - (b.doc ?? -1) || (a.page ?? 0) - (b.page ?? 0) || line(a) - line(b) || (a.x ?? 0) - (b.x ?? 0));
    }
    return out;
  }, [payload, myRole, isTemplate]);

  const isDone = (t) => t.type === 'sign' ? signedHere(t.id)
    : t.type === 'check' ? !!values[t.id]
      : t.type === 'upload' ? !!uploads[t.id]
        : String(values[t.id] || '').trim() !== '' || !!savedMask(t.id);
  const required = tasks.filter(t => t.required);
  const outstanding = required.filter(t => !isDone(t));
  const doneCount = required.length - outstanding.length;
  const allDone = outstanding.length === 0;
  const nextTask = outstanding[0];

  const jumpTo = (task) => {
    const el = task && fieldRefs.current[task.id];
    if (el) {
      el.scrollIntoView?.({ behavior: scrollBehavior(), block: 'center' });
      // One quick pulse says "this one" once it is in view.
      if (motionWait(1)) el.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.05)' }, { transform: 'scale(1)' }], { duration: 280, easing: EASE_STANDARD });
      el.focus?.({ preventScroll: true });
    }
  };
  // Declared here, not beside the other tab state further down: cursorId is
  // read during render just below, and a const used above its declaration is
  // a ReferenceError.
  const [started, setStarted] = useState(false);
  const [cursorId, setCursorId] = useState('');
  // Where the tab is standing, and where a click would take the signer. They
  // are NOT the same field: the tab sits level with the field you are on and
  // is labelled with the one it will jump to, so "NEXT Signature" reads as a
  // promise about the click rather than a label for the box beside it
  // (Sagar, Sep 22 2026). Before START it is parked at the top of the page,
  // and at the last field it becomes END, which goes to the finish bar.
  // Every empty box is a stop, optional ones too (Neil, 12/22/2026: it went
  // straight to END past them); only required ones hold Finish back.
  const cursorTask = tasks.find(t => t.id === cursorId) || null;
  const cursorIdx = cursorTask ? tasks.indexOf(cursorTask) : -1;
  // Strictly what comes AFTER the tab, in document order. No wrapping back to
  // a field above: at the last field the tab reads END, and anything skipped
  // is still named by the counter and by the bar under the document.
  const nextTarget = started
    ? tasks.slice(cursorIdx + 1).find(t => !isDone(t)) || null
    : tasks.find(t => !isDone(t)) || null;
  const atEnd = started && !nextTarget;

  const jumpNext = () => {
    setBarHidden(true);
    if (atEnd) {                       // nothing left above - go to the finish bar
      // The bar under the document, wherever the scrolling happens: inside
      // Nexus the signing panel scrolls, not the window (B6, 12/10/2026).
      if (endBarRef.current?.scrollIntoView) endBarRef.current.scrollIntoView({ block: 'end', behavior: scrollBehavior() });
      else window.scrollTo({ top: document.body.scrollHeight, behavior: scrollBehavior() });
      return;
    }
    setStarted(true);
    setCursorId(nextTarget?.id || '');
    jumpTo(nextTarget);
  };
  // The phone's one button (Neil, 12/10/2026, after DocuSign's Next): it is
  // not beside any field, so it simply goes to the next empty one after the
  // last it went to, and round again to one that was skipped.
  const goTo = (t) => {
    if (!t) return;
    setBarHidden(true);
    setStarted(true);
    setCursorId(t.id);
    jumpTo(t);
  };
  const phoneNext = () => {
    goTo(nextTarget || outstanding[0]);
  };
  // A signed block opens the pad again, to change the signature.
  const signBox = (id) => {
    if (!payload.myTurn) return;
    setStarted(true);
    setCursorId(id);                   // Next goes on from here
    if (!sig || signedHere(id)) setPadFor(id);
    else setSignedBoxes(b => ({ ...b, [id]: true }));
  };
  const [moreOpen, setMoreOpen] = useState(false);
  // Back on the same link with answers saved: once every page is drawn, go to
  // the first box still empty - unless the signer is already moving.
  const docsTotal = (payload.source === 'template' ? 0 : 1) + (payload.documents || []).length;
  const docsReady = !needsGate && Object.keys(pageCounts).length >= docsTotal;
  const cameBack = payload.myTurn && payload.myStatus !== 'signed'
    && !!(Object.keys(payload.myValues || {}).length || Object.keys(payload.savedMasks || {}).length);
  const resumed = useRef(false);
  useEffect(() => {
    if (!docsReady || !cameBack || resumed.current) return;
    resumed.current = true;
    if (!started && !barHidden) phoneNext();
  });
  // Not every party signs. An approver approves and a certified-delivery
  // recipient acknowledges: the server has always refused a signature from
  // them ("an approver does not sign this document"), but the screen offered
  // Finish anyway, so those parties were simply stuck (Sagar, Sep 22 2026).
  const partyRole = payload.myPartyRole || 'signer';
  const actsNotSigns = partyRole === 'approver' || partyRole === 'certified_delivery';
  const actLabel = partyRole === 'approver' ? 'Approve' : 'Acknowledge';
  const primaryLabel = actsNotSigns ? actLabel : 'Finish';
  // An approver has no fields and no signature to give - consent and their
  // turn are the whole of it.
  const canAct = payload.myTurn && consent && (actsNotSigns || allDone);
  const submitAct = () => onAct?.({ consent, note: '',
    format_demonstrated: formatDemonstrated });
  const primaryAction = () => (actsNotSigns ? submitAct() : submitSigned());

  // One definition of "finish", used by the bar at the top and the one that
  // follows the signer down the page.
  const submitSigned = () => onSubmit({
    consent, signature_kind: sig?.kind === 'drawn' ? 'drawn' : 'typed',
    signature_data: sig?.data || payload.myName, field_values: values,
    format_demonstrated: formatDemonstrated, pages_viewed: seenPages.current.size,
    pages_total: pagesTotal,
  });

  // The guide tab rides alongside the field it points at, instead of sitting
  // at the top of the document (Sagar, Sep 22 2026: "make sure I don't have to
  // scroll to the top again and again"). Fixed to the viewport's left edge and
  // moved to the next field's own row as the page scrolls, clamped inside the
  // viewport so it is always reachable - the way DocuSign's tab behaves.
  const [tabTop, setTabTop] = useState(null);
  // The tab hangs off the DOCUMENT's left edge, not the window's: pinned to the
  // window it floated in the empty margin far from the page (Sagar, Sep 22
  // 2026). It still tracks the current field's row vertically.
  const [tabLeft, setTabLeft] = useState(0);
  const docRef = useRef(null);
  const finishBarRef = useRef(null);      // the pinned Finish bar - the tab stays below it
  const endBarRef = useRef(null);         // the bar under the document - the tab stays above it
  // The opening bar stands down as soon as the signer engages with the
  // document - by scrolling past its first screen, or by pressing START.
  const [barHidden, setBarHidden] = useState(false);
  useEffect(() => {
    if (!payload.myTurn || barHidden) return undefined;
    // Heard in the capture phase: inside Nexus it is the signing panel that
    // scrolls, and its scroll never reaches the window.
    const onScroll = (e) => { if (Math.max(window.scrollY, e?.target?.scrollTop || 0) > 120) setBarHidden(true); };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => window.removeEventListener('scroll', onScroll, { capture: true });
  }, [payload.myTurn, barHidden]);
  useEffect(() => {
    if (!payload.myTurn || (!nextTarget && !started)) { setTabTop(null); return undefined; }
    let raf = 0;
    const place = () => {
      raf = 0;
      const doc = docRef.current?.getBoundingClientRect();
      // Just outside the page when there is room for it, otherwise overlapping
      // its edge - never off-screen, and never adrift in the margin.
      if (doc) setTabLeft(Math.max(0, Math.min(window.innerWidth - 70, doc.left - 46)));
      const bar = finishBarRef.current?.getBoundingClientRect();
      const min = Math.max(12, bar ? bar.bottom + 6 : 0);
      // Never on the bar under the document once it is in view: the tab sat
      // over its own "Go to Signature" (B6, 12/10/2026).
      const end = endBarRef.current?.getBoundingClientRect();
      const floor = end && end.top < window.innerHeight ? end.top - 44 : window.innerHeight - 110;
      const max = Math.max(min, Math.min(window.innerHeight - 110, floor));
      // Until START is pressed the tab waits at the TOP of the document, where
      // the signer's eye already is - not beside a field further down that
      // they have not been introduced to yet.
      const el = started ? fieldRefs.current[(cursorTask || nextTarget || {}).id] : null;
      const anchor = el ? el.getBoundingClientRect() : doc;
      if (!anchor) return;
      const y = el ? anchor.top + anchor.height / 2 - 17 : anchor.top + 10;
      setTabTop(Math.max(min, Math.min(max, y)));
    };
    place();
    const onMove = () => { if (!raf) raf = requestAnimationFrame(place); };
    // Capture: the panel that scrolls inside Nexus never tells the window, so
    // the tab used to stay where it was and lose its field mid-page (B6).
    window.addEventListener('scroll', onMove, { passive: true, capture: true });
    window.addEventListener('resize', onMove);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onMove, { capture: true });
      window.removeEventListener('resize', onMove);
    };
  }, [payload.myTurn, started, cursorTask, nextTarget, zoom]);

  // The floating zoom rises above the bar under the document once that bar
  // is on screen - it sat over that bar's Finish (B7, 12/10/2026).
  const [zoomLift, setZoomLift] = useState(0);
  useEffect(() => {
    if (narrow || isTemplate) return undefined;
    let raf = 0;
    const lift = () => {
      raf = 0;
      const end = endBarRef.current?.getBoundingClientRect();
      setZoomLift(end && end.top < window.innerHeight ? Math.min(window.innerHeight - 60, Math.max(0, window.innerHeight - end.top + 10)) : 0);
    };
    lift();
    const onMove = () => { if (!raf) raf = requestAnimationFrame(lift); };
    window.addEventListener('scroll', onMove, { passive: true, capture: true });
    window.addEventListener('resize', onMove);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onMove, { capture: true });
      window.removeEventListener('resize', onMove);
    };
  }, [narrow, isTemplate]);
  const zoomControls = (
    <>
      <button className="secondary-btn" title="Zoom out" aria-label="Zoom out"
        disabled={zoom <= zoomMin}
        onClick={() => setZoom(z => Math.max(zoomMin, +(z - (narrow ? 0.25 : 0.15)).toFixed(2)))}
        style={{ padding: '5px 9px' }}><ZoomOut size={13} /></button>
      <span style={{ fontSize: 12, fontWeight: 700, minWidth: 44, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
        {Math.round(zoom * 100)}%
      </span>
      <button className="secondary-btn" title="Zoom in" aria-label="Zoom in"
        disabled={zoom >= zoomMax}
        onClick={() => setZoom(z => Math.min(zoomMax, +(z + (narrow ? 0.25 : 0.15)).toFixed(2)))}
        style={{ padding: '5px 9px' }}><ZoomIn size={13} /></button>
    </>
  );
  const sigPreview = (h = 40) => sig?.kind === 'drawn'
    ? <img src={sig.data} alt="signature" style={{ maxHeight: h, maxWidth: '100%', display: 'block' }} />
    : <span style={{ fontFamily: '"Segoe Script","Brush Script MT",cursive', fontSize: h * 0.55 }}>{sig?.data}</span>;

  const signHereTab = (key) => (
    <button ref={el => { fieldRefs.current[key] = el; }} className="nx-press" onClick={() => signBox(key)} disabled={!payload.myTurn}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '10px 22px', borderRadius: 8,
        background: '#fbbf24', color: '#78350f', border: 'none', fontWeight: 800, fontSize: 13,
        cursor: payload.myTurn ? 'pointer' : 'default', fontFamily: 'Inter,sans-serif',
        boxShadow: '0 2px 6px rgba(245,158,11,0.45)', position: 'relative' }}>
      <span style={{ position: 'absolute', left: -7, top: '50%', transform: 'translateY(-50%)', width: 0, height: 0, borderTop: '7px solid transparent', borderBottom: '7px solid transparent', borderRight: '7px solid #fbbf24' }} />
      <PenTool size={14} /> Sign here
    </button>
  );

  function renderPara(para, pi) {
    const parts = [];
    let last = 0, m;
    const re = new RegExp(FIELD_RE.source, 'g');
    while ((m = re.exec(para)) !== null) {
      if (m.index > last) parts.push(<span key={`${pi}-t${last}`}>{para.slice(last, m.index)}</span>);
      const [, type, role, label = ''] = m;
      const mine = role === myRole;
      const key = `${pi}-${m.index}`;
      if (type === 'sign') {
        parts.push(
          <span key={key} style={{ display: 'block', margin: '12px 0' }}>
            {mine ? (
              signedHere(`sig-${key}`) ? (
                <button ref={el => { fieldRefs.current[`sig-${key}`] = el; }} onClick={() => signBox(`sig-${key}`)} title="Change signature"
                  style={{ display: 'inline-block', minWidth: 200, background: 'rgba(16,185,129,0.06)', border: '1.5px solid #10b981', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', textAlign: 'left' }}>
                  {sigPreview(44)}
                  <span style={{ display: 'block', borderTop: '1px solid #111827', marginTop: 5, paddingTop: 3, fontSize: 11, color: 'var(--muted)', fontFamily: 'Inter,sans-serif' }}>{payload.myName}</span>
                </button>
              ) : signHereTab(`sig-${key}`)
            ) : othersSigned[role] ? (
              <span style={{ display: 'inline-block', minWidth: 200, padding: '8px 16px', borderRadius: 8, border: '1.5px solid rgba(21,128,61,0.3)', background: 'rgba(16,185,129,0.07)' }}>
                {othersSigned[role].signatureKind === 'drawn' && String(othersSigned[role].signatureData || '').startsWith('data:image')
                  ? <img src={othersSigned[role].signatureData} alt={`${othersSigned[role].name} signature`} style={{ height: 44, maxWidth: 240, objectFit: 'contain', display: 'block' }} />
                  : <span style={{ fontFamily: '"Segoe Script",cursive', fontSize: 22 }}>{othersSigned[role].signatureData || othersSigned[role].name}</span>}{/* type-ok: a signature preview */}
                <span style={{ display: 'block', borderTop: '1px solid #111827', marginTop: 5, paddingTop: 3, fontSize: 11, color: 'var(--muted)', fontFamily: 'Inter,sans-serif' }}>{othersSigned[role].name}</span>
              </span>
            ) : (
              <span style={{ display: 'inline-block', padding: '9px 18px', borderRadius: 8, border: '1.5px dashed var(--line)', color: 'var(--muted)', fontSize: 12, background: 'var(--mist)' }}>
                <Clock size={11} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                {(payload.parties || []).find(p => p.roleKey === role)?.name || role} signs here
              </span>
            )}
          </span>);
      } else if (type === 'date') {
        parts.push(<span key={key} style={{ color: 'var(--muted)', fontSize: 13, fontStyle: mine ? 'italic' : 'normal', borderBottom: '1px dotted var(--line)' }}>
          {mine ? (sig ? formatDate(new Date()) : 'date signed')
            : (othersSigned[role]?.signedAt ? formatDate(othersSigned[role].signedAt) : 'date signed')}</span>);
      } else if (type === 'initials') {
        parts.push(<span key={key} style={{ fontFamily: '"Segoe Script",cursive', fontWeight: 700, padding: '0 4px', borderBottom: '1px solid var(--line)' }}>
          {mine ? initialsOf(payload.myName) : (othersSigned[role] ? initialsOf(othersSigned[role].name) : '··')}</span>);
      } else if (type === 'check') {
        const k = `check:${label}`;
        parts.push(
          <label key={key} ref={el => { fieldRefs.current[k] = el; }}
            style={{ display: 'flex', alignItems: 'flex-start', gap: 10, margin: '10px 0', cursor: mine && payload.myTurn ? 'pointer' : 'default', fontSize: 14,
              padding: '8px 12px', borderRadius: 8, background: mine ? (values[k] ? 'rgba(16,185,129,0.07)' : 'rgba(251,191,36,0.12)') : 'transparent',
              border: mine ? `1.5px solid ${values[k] ? '#10b981' : '#fbbf24'}` : '1px solid transparent' }}>
            <input type="checkbox" disabled={!mine || !payload.myTurn} checked={mine ? !!values[k] : !!othersFilled[k]}
              onChange={e => setVal(k, e.target.checked)} style={{ width: 17, height: 17, marginTop: 2, accentColor: '#10b981' }} />
            <span>{label}{mine && !values[k] && <span style={{ color: 'var(--dk-amber-ink, #b45309)', fontWeight: 700, fontSize: 11, marginLeft: 8, fontFamily: 'Inter,sans-serif' }}>REQUIRED</span>}</span>
          </label>);
      } else if (type === 'text') {
        const k = `text:${label}`;
        parts.push(mine
          ? <span key={key} style={{ display: 'inline-block', verticalAlign: 'middle' }}>
              <input ref={el => { fieldRefs.current[k] = el; }} className="form-input" placeholder={label} value={values[k] || ''} disabled={!payload.myTurn}
                aria-invalid={fieldErr?.field === k ? 'true' : undefined}
                onChange={e => setVal(k, e.target.value)} style={{ display: 'inline-block', width: 220, margin: '2px 0', borderColor: fieldErr?.field === k ? '#dc2626' : '#fbbf24' }} />
              {fieldErr?.field === k && <span role="alert" style={{ display: 'block', fontSize: 12, color: 'var(--dk-red-ink, #b91c1c)', fontWeight: 700, fontFamily: 'Inter,sans-serif', marginTop: 2 }}>{fieldErr.message}</span>}
            </span>
          : <span key={key} title={`${(payload.parties || []).find(p => p.roleKey === role)?.name || 'Another signer'}`}
              style={{ borderBottom: '1px solid var(--line)', minWidth: 130, display: 'inline-block', fontSize: othersFilled[k] ? 14 : 12,
                color: othersFilled[k] ? '#374151' : 'var(--muted)', background: othersFilled[k] ? 'rgba(16,185,129,0.07)' : 'transparent',
                borderRadius: othersFilled[k] ? 4 : 0, padding: othersFilled[k] ? '1px 5px' : 0 }}>{othersFilled[k] || label}</span>);
      }
      last = m.index + m[0].length;
    }
    if (last < para.length) parts.push(<span key={`${pi}-end`}>{para.slice(last)}</span>);
    // pre-wrap: the template editor lets authors put line breaks inside a
    // paragraph - signers must see them too, not a collapsed single line.
    // A typed letter grows by its words and re-wraps: pinched in, it reads
    // larger with no sideways scrolling (Neil, 12/10/2026).
    return <div key={pi} style={{ margin: '0 0 13px', fontSize: 15 * zoom, lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>{parts}</div>;
  }

  const signingOverlay = (docFields) => (pageIdx) => (
    <>
      {(docFields || []).filter(f => f.page === pageIdx).map(f => {
        const mine = f.role === myRole;
        const st = { position: 'absolute', left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%` };
        // A phone zooms the page into any field typed under 16px (iOS), so
        // the signer's text box and dropdown render at 16px and are scaled
        // down to the 11px look - same box on the page, no zoom (phone pass,
        // Oct 29 2026). Borders and padding are drawn 16/11 larger to match.
        // Everything written in a field grows with the page, so a signer who
        // pinched in reads the words at the size they asked for.
        const Z = 16 / 11;
        const zoomSafe = { ...st, width: `${f.w * 100 * Z}%`, height: `${f.h * 100 * Z}%`, fontSize: 16 * zoom, transform: `scale(${1 / Z})`, transformOrigin: '0 0' }; // type-ok: iOS zooms a field under 16px
        if (f.type === 'merge') {
          // Printed from the offer at send; the same for every signer, never typed.
          return <span key={f.id} title={MERGE_LABEL[f.merge] || 'Offer field'}
            style={{ ...st, display: 'flex', alignItems: 'center', fontSize: 11 * zoom, color: '#111827', paddingLeft: 3, whiteSpace: 'nowrap', overflow: 'hidden', fontFamily: 'Helvetica,Arial,sans-serif' }}>{f.value || ''}</span>;
        }
        if (f.type === 'sign' && mine) {
          const signed = signedHere(f.id);
          return (
            <button key={f.id} ref={el => { fieldRefs.current[f.id] = el; }} onClick={() => signBox(f.id)}
              style={{ ...st, border: `2px solid ${signed ? '#10b981' : '#fbbf24'}`, background: signed ? 'rgba(16,185,129,0.08)' : 'rgba(251,191,36,0.28)', borderRadius: 6, cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', fontFamily: 'Inter,sans-serif', boxShadow: signed ? 'none' : '0 2px 8px rgba(245,158,11,0.4)' }}>
              {signed && sig.kind === 'drawn' ? <img src={sig.data} alt="signature" style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }} /> : signed ? sigPreview(28 * zoom) : <span style={{ fontSize: 11 * zoom, fontWeight: 800, color: 'var(--dk-amber-ink, #78350f)', display: 'inline-flex', alignItems: 'center', gap: 4 }}><PenTool size={11 * zoom} /> Sign</span>}
            </button>);
        }
        if (f.type === 'check' && mine) {
          return <input key={f.id} ref={el => { fieldRefs.current[f.id] = el; }} type="checkbox" aria-label={f.label || 'Checkbox'} checked={!!values[f.id]} disabled={!payload.myTurn}
            onChange={e => setVal(f.id, e.target.checked)} style={{ ...st, accentColor: '#10b981', cursor: 'pointer' }} />;
        }
        if (f.type === 'text' && mine) {
          // A `format` (ssn, routing, date_mmddyyyy ...) masks the box as the
          // signer types; the server's 422 sentence shows under it.
          return <SignTextField key={f.id} field={f} innerRef={el => { fieldRefs.current[f.id] = el; }} value={values[f.id]} disabled={!payload.myTurn} saved={savedMask(f.id)}
            onChange={v => setVal(f.id, v)} style={st} inputStyle={zoomSafe} error={fieldErr?.field === f.id ? fieldErr.message : ''} />;
        }
        if (f.type === 'dropdown' && mine) {
          return (
            <select key={f.id} ref={el => { fieldRefs.current[f.id] = el; }} aria-label={f.label || 'Choose one'} value={values[f.id] || ''} disabled={!payload.myTurn}
              onChange={e => setVal(f.id, e.target.value)}
              style={{ ...zoomSafe, border: `2.2px solid ${values[f.id] ? '#10b981' : '#fbbf24'}`, borderRadius: 6,
                fontFamily: 'Inter,sans-serif', background: values[f.id] ? 'rgba(16,185,129,0.07)' : 'rgba(251,191,36,0.12)', cursor: 'pointer' }}>
              <option value="">- select -</option>
              {(f.options || []).map(o => <option key={o} value={o}>{o}</option>)}
            </select>);
        }
        if (f.type === 'radio' && mine) {
          return (
            <div key={f.id} ref={el => { fieldRefs.current[f.id] = el; }}
              style={{ ...st, display: 'flex', flexDirection: 'column', justifyContent: 'space-around',
                border: `1.5px solid ${values[f.id] ? '#10b981' : '#fbbf24'}`, borderRadius: 4, padding: '1px 4px', overflow: 'hidden',
                background: values[f.id] ? 'rgba(16,185,129,0.05)' : 'rgba(251,191,36,0.1)', fontFamily: 'Inter,sans-serif' }}>
              {(f.options || []).map(o => (
                <label key={o} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11 * zoom, whiteSpace: 'nowrap', overflow: 'hidden', cursor: payload.myTurn ? 'pointer' : 'default' }}>
                  <input type="radio" name={f.id} checked={values[f.id] === o} disabled={!payload.myTurn}
                    onChange={() => setVal(f.id, o)} style={{ width: 11, height: 11, accentColor: '#10b981', flexShrink: 0 }} />
                  {o}
                </label>
              ))}
            </div>);
        }
        if (f.type === 'upload' && mine) {
          return <UploadField key={f.id} field={f} style={st}
            innerRef={el => { fieldRefs.current[f.id] = el; }}
            record={uploads[f.id]} busy={uploading === f.id} disabled={!payload.myTurn}
            error={uploadErr?.fieldId === f.id ? uploadErr.message : ''}
            accept={UPLOAD_ACCEPT} hint={limit.hint}
            onFile={file => takeFile(f.id, file)} />;
        }
        if (f.type === 'name') {
          const nm = mine ? payload.myName : ((payload.parties || []).find(p => p.roleKey === f.role)?.name || '');
          return <span key={f.id} style={{ ...st, display: 'flex', alignItems: 'center', fontSize: 11 * zoom, color: 'var(--muted)', border: '1px dotted #d1d5db', borderRadius: 4, paddingLeft: 4, background: 'rgba(255,255,255,0.6)', whiteSpace: 'nowrap', overflow: 'hidden' }}>{nm}</span>;
        }
        if (f.type === 'date' && mine) {
          return <span key={f.id} style={{ ...st, display: 'flex', alignItems: 'center', fontSize: 11 * zoom, color: 'var(--muted)', border: '1px dotted #d1d5db', borderRadius: 4, paddingLeft: 4, background: 'rgba(255,255,255,0.6)', whiteSpace: 'nowrap', overflow: 'hidden' }}><span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{sig ? formatDate(new Date()) : (narrow && zoom < 1.5 ? 'Date' : 'Date Signed')}</span></span>;
        }
        if (f.type === 'initials' && mine) {
          return <span key={f.id} style={{ ...st, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: '"Segoe Script",cursive', fontSize: 12 * zoom, border: '1px dotted #d1d5db', borderRadius: 4, background: 'rgba(255,255,255,0.6)' }}>{initialsOf(payload.myName)}</span>;
        }
        // Another party's box. If they have already filled or signed it, that
        // is shown - read-only, in a light tint - because this signer is
        // agreeing to the document AS IT STANDS, and an empty box reads as an
        // unagreed term (Sagar, Sep 22 2026). Only still-outstanding boxes
        // stay as an empty placeholder.
        return <OtherPartyField key={f.id} field={f} style={st} payload={payload} />;
      })}
    </>
  );

  // -- Paper flow -----------------------------------------------------------
  // Neil, Sep 16: the paper option must carry the signer the whole way -
  // "how would you like to return it? ... first download this and then scan
  // it in" - instead of dropping them back in their inbox. Three steps:
  // choose how to return it, download and print, upload the scan. Fax was
  // explicitly ruled out, so upload is the only return method offered.
  const [historyOpen, setHistoryOpen] = useState(false);
  const [paperStep, setPaperStep] = useState(0);   // 0 = closed, 1..3
  const [paperFile, setPaperFile] = useState(null);
  const [paperBusy, setPaperBusy] = useState(false);
  const [paperErr, setPaperErr] = useState('');

  const submitPaper = async () => {
    if (!paperFile || !paperApi) return;
    setPaperBusy(true); setPaperErr('');
    try {
      await paperApi(paperFile);
      setPaperStep(0);
    } catch (e) { setPaperErr(e.message || 'That file could not be uploaded.'); }
    setPaperBusy(false);
  };

  // One sheet for the three steps; the footer follows the step.
  const paperModal = (
    <Modal zIndex={1400} onClose={() => setPaperStep(0)}
      title={(
        <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Printer size={17} style={{ color: 'var(--pine)', flexShrink: 0 }} />
          <span>Sign on Paper</span>
          <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 700 }}>Step {paperStep} of 3</span>
        </span>
      )}
      footer={(close) => (
        paperStep === 1 ? (
          <>
            <button className="secondary-btn" onClick={() => close()}>Cancel</button>
            <button className="primary-btn" onClick={() => setPaperStep(2)}>Continue</button>
          </>
        ) : paperStep === 2 ? (
          <>
            <button className="secondary-btn" onClick={() => setPaperStep(1)}>Back</button>
            <button className="primary-btn" onClick={() => setPaperStep(3)}>I Have Signed It</button>
          </>
        ) : (
          <>
            <button className="secondary-btn" onClick={() => setPaperStep(2)}>Back</button>
            <button className="primary-btn" disabled={!paperFile || paperBusy} onClick={submitPaper}
              style={{ opacity: paperFile && !paperBusy ? 1 : 0.5, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              {paperBusy ? <Spinner size={14} /> : <Check size={14} />}
              Submit Signed Copy
            </button>
          </>
        )
      )}>
        {paperStep === 1 && (
            <div>
              <p style={{ fontSize: 13, lineHeight: 1.6, margin: '0 0 16px' }}>
                How would you like to return the signed document?
              </p>
              <label style={{ display: 'flex', gap: 11, alignItems: 'flex-start', border: '1.5px solid var(--pine)',
                background: 'rgba(22,101,52,0.06)', borderRadius: 10, padding: '13px 15px', cursor: 'pointer' }}>
                <input type="radio" name="paper-return" defaultChecked
                  style={{ width: 15, height: 15, marginTop: 2, accentColor: 'var(--pine)' }} />
                <span>
                  <span style={{ display: 'block', fontSize: 13, fontWeight: 700 }}>Upload a scan</span>
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.5 }}>
                    Print it, sign it, then scan or photograph it and upload it here. Your signed
                    copy goes straight onto this request.
                  </span>
                </span>
              </label>
            </div>
        )}

        {paperStep === 2 && (
            <div>
              <p style={{ fontSize: 13, lineHeight: 1.6, margin: '0 0 14px' }}>
                Download the document, print it, and sign it by hand. Come back to this page when
                you have a scan ready - this link stays valid.
              </p>
              {(payload.copyUrl || copyApi) && (
                <button className="primary-btn" onClick={downloadDoc} disabled={!!copyBusy}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 13 }}>
                  <Download size={14} /> Download the Document
                </button>
              )}
            </div>
        )}

        {paperStep === 3 && (
            <div>
              <p style={{ fontSize: 13, lineHeight: 1.6, margin: '0 0 14px' }}>
                Upload your signed copy. Make sure every signed page is included and readable.
              </p>
              <label style={{ display: 'block', border: `1.5px dashed ${paperFile ? '#10b981' : 'var(--line)'}`,
                borderRadius: 10, padding: '20px 16px', textAlign: 'center', cursor: 'pointer',
                background: paperFile ? 'rgba(16,185,129,0.06)' : 'var(--mist)' }}>
                <input type="file" accept={UPLOAD_ACCEPT} style={{ display: 'none' }}
                  onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { setPaperFile(f); setPaperErr(''); } }} />
                {paperFile
                  ? <span style={{ fontSize: 13, fontWeight: 700, color: '#065f46', display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                      <Check size={14} /> {paperFile.name}
                    </span>
                  : <span style={{ fontSize: 13, color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                      <UploadCloud size={15} /> Choose your scanned copy
                    </span>}
              </label>
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: '10px 0 0', lineHeight: 1.55 }}>
                {payload.uploadLimit?.hint || 'PDF or an image'}. Once uploaded, your signature is
                recorded on this request as a wet signature and the sender is notified.
              </p>
              {paperErr && (
                <p style={{ fontSize: 13, color: 'hsl(var(--color-red))', margin: '10px 0 0', fontWeight: 600 }}>{paperErr}</p>
              )}
            </div>
        )}
    </Modal>
  );

  // Hoisted out of the return so the consent/OTP gates can render it too: a
  // signer who would rather use paper says so on the FIRST screen, long before
  // the document exists to decline from. A question with a reason box, so the
  // centered card. Back keeps the typed reason; the close question's Discard
  // (and a close with nothing typed) clears it.
  const declineModal = (
    <Modal zIndex={1400} placement="center" title="Sign on Paper Instead"
      onClose={(how) => { if (how !== 'back') setDeclineReason(''); setDeclineOpen(false); }}
      isDirty={declineDirty} onSave={() => setDeclineOpen(false)}
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close('back')}>Back</button>
          <button className="primary-btn" disabled={busy} onClick={() => onDecline(declineReason)}
            style={{ background: 'hsl(var(--color-red-solid))', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <XCircle size={14} /> Decline to Sign Electronically
          </button>
        </>
      )}>
        <div className="nx-fill">
          <p style={{ fontSize: 13, lineHeight: 1.6, margin: '0 0 14px', color: 'var(--muted)' }}>
            Tell the sender you would rather sign on paper and they will arrange it - download a
            copy above, print and sign it, then return the scan to them directly. Nothing is
            signed electronically.
          </p>
          <label style={FL}>Reason (Shared With the Sender)</label>
          <textarea className="form-input" rows={3} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }}
            value={declineReason} onChange={e => setDeclineReason(e.target.value)} autoFocus />
        </div>
    </Modal>
  );

  if (needsGate) return (
    <div style={SIGN_GREEN}>
      <SigningGate payload={payload} gateApi={gateApi} onCleared={onCleared}
        resumed={payload.gate === 'otp' && sawDoc}
        onDecline={() => (paperApi ? setPaperStep(1) : setDeclineOpen(true))} />
      {declineOpen && declineModal}
      {paperStep > 0 && paperModal}
      {historyOpen && historyApi && (
        <HistoryPanel loadHistory={historyApi} zIndex={1450} onClose={() => setHistoryOpen(false)} />
      )}
    </div>
  );

  // One count for the whole packet, matching its contents page. A typed letter
  // has no pages until it is sealed, so its documents keep their own counts.
  const docPages = docsReady && !isTemplate ? Object.values(pageCounts).reduce((n, c) => n + c, 0) : 0;
  const firstPageOf = (di) => 1 + (pageCounts.main || 0) + (payload.documents || []).slice(0, di).reduce((n, _, i) => n + (pageCounts[i] || 0), 0);
  const inHeader = !!finishSlot;
  const phoneBar = narrow && inHeader;
  const onGreen = phoneBar && finishSlot?.dataset?.tone === 'green';
  // Progress (the way in to what is left) and Finish, drawn in the header
  // when the screen has one and pinned over the page when it does not.
  const progressControl = (
          actsNotSigns || !required.length ? (
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {actsNotSigns ? 'Nothing to fill in' : 'Ready to sign'}
            </span>
          ) : (
          <div>
            <button ref={listBtnRef} type="button" onClick={() => setListOpen(o => !o)}
              aria-expanded={listOpen}
              title={allDone ? 'All required fields complete' : `${outstanding.length} required field${outstanding.length === 1 ? '' : 's'} left`}
              style={{ background: 'none', border: 'none', padding: '2px 0', cursor: 'pointer', fontFamily: 'Inter,sans-serif',
                fontSize: phoneBar ? 14 : 12, fontWeight: 700, color: onGreen ? 'rgba(255,255,255,0.95)' : allDone ? 'hsl(var(--color-green))' : 'var(--muted)', whiteSpace: 'nowrap',
                display: 'flex', alignItems: 'center', gap: 6 }}>
              {!(inHeader && narrow) && <span style={{ width: narrow ? 56 : 90, height: 5, borderRadius: 4, background: 'var(--line)', overflow: 'hidden', display: 'inline-block' }}>
                <span style={{ display: 'block', height: '100%', width: '100%', transformOrigin: 'left center', transform: `scaleX(${required.length ? doneCount / required.length : 1})`,
                  background: allDone ? 'hsl(var(--color-green-solid))' : '#fbbf24', transition: 'transform var(--dur-md) var(--ease-out), background-color var(--dur-md) var(--ease-out)' }} />
              </span>}
              {inHeader && narrow
                ? `${outstanding.length} Left`
                : allDone ? 'All fields complete' : `${doneCount} of ${required.length} fields`}
              {allDone ? <CheckCircle size={12} /> : <ChevronDown size={12} style={{ transform: listOpen ? 'rotate(180deg)' : 'none', transition: 'transform var(--dur-sm) var(--ease-out)' }} />}
            </button>
            {/* Portaled so the page's scroll areas can't clip it (phones). */}
            <AnchoredMenu anchorRef={listBtnRef} open={listOpen} onClose={() => setListOpen(false)} align="start" minWidth={250}
              style={{ background: 'var(--card)', border: '1px solid var(--line)',
                borderRadius: 10, boxShadow: 'var(--shadow-lg, 0 8px 28px rgba(0,0,0,0.18))' }}>
              <div style={{ maxWidth: 320, maxHeight: 280, overflowY: 'auto', padding: '8px 0' }}>
                <div style={{ padding: '4px 14px 8px', fontSize: 12, fontWeight: 700, color: 'var(--ink)', borderBottom: '1px solid var(--line)', marginBottom: 4 }}>
                  {allDone ? 'Nothing left to fill' : `${outstanding.length} required field${outstanding.length === 1 ? '' : 's'} left`}
                </div>
                {allDone ? (
                  <div style={{ padding: '10px 14px', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
                    Every required field is complete. Select Finish to submit your signature.
                  </div>
                ) : outstanding.map(t => (
                  <button key={t.id} type="button"
                    onClick={() => { setListOpen(false); jumpTo(t); }}
                    style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', textAlign: 'left',
                      background: 'none', border: 'none', padding: '8px 14px', cursor: 'pointer',
                      fontFamily: 'Inter,sans-serif', fontSize: 13, color: 'var(--ink)' }}>
                    <span style={{ width: 7, height: 7, borderRadius: '50%', background: '#fbbf24', flexShrink: 0 }} />
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{taskName(t)}</span>
                    {Number.isInteger(t.page) && (
                      <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>p. {t.page + 1}</span>
                    )}
                    <ArrowRight size={12} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                  </button>
                ))}
              </div>
            </AnchoredMenu>
          </div>
          )
  );
  // The phone's bar (Neil, 12/10/2026, DocuSign's "Review and complete" bar):
  // what is left, ONE big button - Start, then Next, then Finish once every
  // required field is done - and "..." for everything else. On the public
  // page the bar is Nexus Green (the phone header's color), so its buttons are
  // the white and deep tiles; inside Nexus it is the panel's own header.
  const barBtn = { minHeight: 40, padding: '0 16px', borderRadius: 10, fontSize: 15, fontWeight: 800, fontFamily: 'Inter,sans-serif',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, flexShrink: 0, cursor: 'pointer', border: 'none' };
  const phonePrimary = actsNotSigns || allDone ? (
    <button data-phone-primary disabled={!canAct || busy} onClick={primaryAction}
      className={onGreen ? undefined : 'primary-btn'}
      style={{ ...barBtn, ...(onGreen ? { background: '#fff', color: 'var(--wk-hero-dark, #145d2e)' } : {}), opacity: canAct && !busy ? 1 : 0.55 }}>
      {busy ? <Spinner size={14} /> : <CheckCircle size={15} />} {primaryLabel}
    </button>
  ) : (
    <button data-phone-primary onClick={phoneNext} className="nx-press"
      aria-label={started ? `Next field: ${taskName(nextTarget || outstanding[0])}` : 'Start signing'}
      style={{ ...barBtn, background: '#fbbf24', color: '#78350f', boxShadow: '0 1px 4px rgba(0,0,0,0.18)' }}>
      {started ? 'Next' : 'Start'} <ArrowRight size={15} />
    </button>
  );
  // Everything required is in: Finish leads, and the optional boxes left are
  // still one tap away.
  const phoneOptional = allDone && !actsNotSigns && nextTarget && (
    <button type="button" onClick={phoneNext} aria-label={`Next field: ${taskName(nextTarget)} (Optional)`}
      style={{ ...barBtn, padding: '0 8px', background: 'none', color: 'inherit', fontWeight: 700 }}>
      Next
    </button>
  );
  const moreButton = (
    <button type="button" aria-label="More options" onClick={() => setMoreOpen(true)}
      className={onGreen ? undefined : 'secondary-btn'}
      style={{ width: 40, height: 40, padding: 0, borderRadius: 10, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, cursor: 'pointer',
        ...(onGreen ? { background: 'rgba(0,0,0,0.2)', color: '#fff', border: 'none' } : {}) }}>
      <MoreVertical size={18} />
    </button>
  );
  const finishButton = (
    <button className="primary-btn" disabled={!canAct || busy} onClick={primaryAction}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 7, opacity: canAct && !busy ? 1 : 0.5, fontSize: 13, flexShrink: 0 }}>
      {busy ? <Spinner size={14} /> : <CheckCircle size={14} />} {primaryLabel}
    </button>
  );
  return (
    <div style={SIGN_GREEN}>
      {/* The Finish bar (Neil, Oct 22: "I absolutely hate that Finish is all
          the way at the bottom ... a bar at the top that lets you click
          Finish so you don't miss it"). Where the screen has a header of its
          own - the signing panel in Nexus, the public signing page - progress
          and Finish stand at that header's right, outside what scrolls, so
          they never sit over the document (Neil, 12/10/2026: "It's weird that
          the finish button doesn't just stay fixed on the top right and
          instead covers the document"). Without a header they pin to the top
          of what scrolls, as before. The counter is the way IN to the list of
          what is left: a bare "3/8" tells a signer they are not finished but
          not what is missing (review section 7). */}
      {payload.myTurn && (finishSlot ? createPortal(
        <div ref={finishBarRef} className="nx-finish-bar" data-testid="finish-bar" data-in-header
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, minWidth: 0 }}>
          <div data-phone-bar={phoneBar ? '' : undefined} style={{ display: 'flex', alignItems: 'center', gap: narrow ? 8 : 14, ...(onGreen ? { color: '#fff' } : {}) }}>
            {!(phoneBar && (allDone || actsNotSigns)) && progressControl}
            {phoneBar && phoneOptional}
            {phoneBar ? phonePrimary : finishButton}
            {phoneBar && moreButton}
          </div>
          {/* The server's 422 sentence, once more beside Finish: the field it
              names may be on page 4 of a 5-page I-9 while the signer is
              looking at page 1. The field's own note is the live region (the
              alert); this line is a plain repeat, so it is not announced twice. */}
          {fieldErr && (
            <span data-testid="finish-bar-error" style={{ maxWidth: 360, textAlign: 'right', fontSize: 12, fontWeight: 600, color: 'var(--dk-red-ink, #b91c1c)', lineHeight: 1.35 }}>
              {fieldErr.message}
            </span>
          )}
        </div>, finishSlot) : (
        <div ref={finishBarRef} className="nx-finish-bar" data-testid="finish-bar"
          style={{ position: 'sticky', top: 0, zIndex: 26, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
            background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
            padding: narrow ? 'calc(8px + env(safe-area-inset-top, 0px)) 12px 8px' : '8px 14px' }}>
          {fieldErr && (
            <span data-testid="finish-bar-error" style={{ flexBasis: '100%', fontSize: 12, fontWeight: 600, color: 'var(--dk-red-ink, #b91c1c)', lineHeight: 1.35 }}>
              {fieldErr.message}
            </span>
          )}
          {progressControl}
          <span style={{ flex: 1 }} />
          {finishButton}
        </div>
      ))}
      {/* The opening bar: what has been done so far and what is left. It is an
          INTRODUCTION, not furniture - once the signer starts, or scrolls into
          the document, it gets out of the way and the tab plus the bar under
          the document carry the rest (Sagar, Sep 22 2026). */}
      {payload.myTurn && !barHidden && !phoneBar && (
        <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, padding: '10px 16px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', boxShadow: '0 2px 8px rgba(0,0,0,0.07)' }}>
          {/* On a phone the sentence takes its own line and is short: squeezed
              beside the links it wrapped one word a line (B7, 12/10/2026). */}
          <span data-intro-line style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, flex: narrow ? '1 1 100%' : 1, minWidth: narrow ? 0 : 240, color: 'var(--muted)' }}>
            <ShieldCheck size={14} style={{ color: 'hsl(var(--color-green))', flexShrink: 0 }} />
            <span>{actsNotSigns
              ? (narrow ? `Identity verified. Review it, then ${actLabel}.` : `Consent recorded and identity verified. Review the document, then ${actLabel}.`)
              : (narrow ? 'Identity verified. Fill in the highlighted fields, then Finish.' : 'Consent recorded and identity verified. Complete the highlighted fields, then Finish.')}</span>
          </span>
          <ConsentDisclosures payload={payload} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {/* UETA section 8: the signer must be able to keep a copy of what
                they are being asked to sign, while they are deciding - not
                only after everyone has signed. Never gated on consent. */}
            {(payload.copyUrl || copyApi) && (
              <button onClick={downloadDoc} disabled={!!copyBusy}
                style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', fontFamily: 'Inter,sans-serif', color: 'var(--muted)', fontSize: 12, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Download size={12} /> Download a copy
              </button>
            )}
            {historyApi && (
              <button onClick={() => setHistoryOpen(true)} disabled={busy}
                title="Everything that has happened to this envelope"
                style={{ background: 'none', border: 'none', color: 'var(--muted)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
                History
              </button>
            )}
            {paperApi && (
              <button onClick={() => setPaperStep(1)} disabled={busy}
                title="Print it, sign it by hand, and upload the scan"
                style={{ background: 'none', border: 'none', color: 'var(--muted)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
                Sign on Paper
              </button>
            )}
            <button onClick={() => setDeclineOpen(true)} disabled={busy} style={{ background: 'none', border: 'none', color: 'var(--muted)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>Decline</button>
          </div>
        </div>
      )}

      {payload.status === 'pending' && (payload.myPartyRole || 'signer') === 'signer'
        && !payload.myTurn && payload.myStatus !== 'signed' && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '11px 15px', borderRadius: 10, background: 'hsla(var(--color-blue),0.08)', color: 'hsl(var(--color-blue))', fontSize: 13, marginBottom: 14 }}>
          <Clock size={15} /> It isn't your turn yet - you'll be notified when it is. You can review the document below.
        </div>
      )}
      {payload.message && !phoneBar && (
        <div style={{ fontSize: 13, color: 'var(--muted)', fontStyle: 'italic', marginBottom: 14 }}>“{payload.message}”</div>
      )}
      {/* CA-rule staff's time sheet (Neil, Oct 18 2026): the meal and rest
          break statement their signature confirms - no question, no tick. */}
      {payload.breakAttestation && payload.myTurn && (
        <BreakStatement attestation={payload.breakAttestation} onReport={onReportBreak} />
      )}
      {/* An upload field is a small box on a page; a rejected file needs to say
          why somewhere the signer will actually read it. */}
      {uploadErr && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '11px 15px', borderRadius: 10,
          background: 'hsla(var(--color-red),0.08)', color: 'hsl(var(--color-red))', fontSize: 13, marginBottom: 14 }}>
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{uploadErr.message}</span>
        </div>
      )}
      {/* A phone has no row above the page to say this in, and Download and
          Print close their menu: pinned, like a refused Finish. */}
      {phoneBar && copyErr && (
        <div role="alert" data-copy-error style={{ position: 'fixed', left: 12, right: 12, bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))', zIndex: 60,
          display: 'flex', alignItems: 'flex-start', gap: 10, padding: '11px 13px', borderRadius: 10, fontSize: 13, lineHeight: 1.5,
          background: '#fef2f2', color: 'hsl(350,62%,32%)', boxShadow: '0 10px 26px rgba(0,0,0,0.16)' }}>
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <span style={{ flex: 1 }}>{copyErr}</span>
          <button type="button" onClick={() => setCopyErr('')} aria-label="Dismiss"
            style={{ background: 'none', border: 0, padding: 4, margin: -4, cursor: 'pointer', color: 'inherit', fontSize: 15, fontWeight: 700, lineHeight: 1 }}>&times;</button>
        </div>
      )}
      {saveApi && payload.myTurn && tasks.some(t => t.type !== 'sign') && (
        <div role="status" data-save-line style={{ fontSize: 12, color: 'var(--muted)', margin: phoneBar ? '10px 6px' : '0 0 14px' }}>
          {progress.failed ? 'Your last answers are not saved yet - trying again.'
            : 'Your answers save as you go. You can leave and come back with the same link.'}
        </div>
      )}
      {tasks.some(t => t.type === 'upload') && payload.myTurn && (
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 14, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Paperclip size={12} />
          Click an attachment box to choose a file - or drop one on it, or press Ctrl+V to paste
          {payload.uploadLimit?.hint ? ` (${payload.uploadLimit.hint})` : ''}.
        </div>
      )}

      <div style={{ position: 'relative' }}>
        {/* The guide tab: plain START until it is first used, then NEXT with
            the name of the field it will take you to. Fixed to the left edge,
            level with that field's own row (see the effect above). */}
        {payload.myTurn && (nextTarget || started) && !phoneBar && (
          <button onClick={jumpNext} className="nx-press"
            aria-label={!started ? 'Start signing'
              : atEnd ? 'Go to the end of the document' : `Next field: ${taskName(nextTarget)}${nextTarget.required ? '' : ' (Optional)'}`}
            style={{ position: 'fixed', left: tabLeft, top: tabTop ?? 120, zIndex: 25, display: 'inline-flex', alignItems: 'center', gap: 5, background: '#fbbf24', color: '#78350f', border: 'none', fontWeight: 800, fontSize: 12, padding: '8px 14px 8px 10px', cursor: 'pointer', fontFamily: 'Inter,sans-serif', borderRadius: '0 8px 8px 0', boxShadow: '0 2px 10px rgba(245,158,11,0.55)', maxWidth: '62vw' }}>
            {!started ? 'START' : atEnd ? 'END' : 'NEXT'}
            {started && !atEnd && (
              <span style={{ fontWeight: 600, opacity: .85, maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {taskName(nextTarget)}{nextTarget.required ? '' : ' (Optional)'}
              </span>
            )}
            <ArrowRight size={13} />
          </button>
        )}
        {/* Document actions: a plain row above the page, NOT a bar that sticks
            to the top of the viewport - it was covering the document as the
            signer scrolled (Sagar, Sep 22 2026). The zoom controls move to
            their own floating cluster in the bottom right, where they are to
            hand without standing between the reader and the page. */}
        {!isTemplate && !phoneBar && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
            {docPages > 0 && (
              <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>
                {docPages} page{docPages === 1 ? '' : 's'}
                {/* Said once, where the zoom is: nobody pinches a page they
                    do not know will grow. */}
                {touch && <span data-pinch-hint style={{ fontWeight: 400 }}> - pinch to zoom</span>}
              </span>
            )}
            <span style={{ flex: 1 }} />
            {narrow && <span data-zoom-inline style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{zoomControls}</span>}
            {(payload.copyUrl || copyApi) && (
              <button className="secondary-btn" onClick={downloadDoc} disabled={!!copyBusy}
                title="Download the document, without the Certificate of Completion" aria-label="Download"
                style={{ padding: narrow ? '5px 9px' : '5px 11px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                {/* On a phone the row also carries the zoom: the words would
                    push Print onto a line of its own, under the tab. */}
                {copyBusy === 'download' ? <Spinner size={13} /> : <Download size={13} />}
                {!narrow && (copyBusy === 'download' ? 'Preparing…' : 'Download')}
              </button>
            )}
            <button className="secondary-btn" onClick={printDoc} disabled={!!copyBusy}
              title="Print the document, without the Certificate of Completion" aria-label="Print"
              style={{ padding: narrow ? '5px 9px' : '5px 11px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              {copyBusy === 'print' ? <Spinner size={13} /> : <Printer size={13} />}
              {!narrow && (copyBusy === 'print' ? 'Preparing…' : 'Print')}
            </button>
            {copyErr && (
              <span role="alert" style={{ fontSize: 12, color: 'hsl(350,62%,42%)', width: '100%', textAlign: 'right' }}>{copyErr}</span>
            )}
          </div>
        )}
        {/* A phone keeps the zoom in the row above the page: floating in the
            corner it sat under the phone's tab bar (B6, 12/10/2026). */}
        {!isTemplate && !narrow && (
          <div data-zoom-float style={{ position: 'fixed', right: 18, bottom: zoomLift ? zoomLift : 'calc(18px + env(safe-area-inset-bottom, 0px))',
            zIndex: 24, display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px',
            border: '1px solid var(--line)', borderRadius: 999, background: 'var(--card)',
            boxShadow: '0 4px 14px rgba(0,0,0,0.16)' }}>
            {zoomControls}
          </div>
        )}
        {/* A packet whose template has no typed letter is only its PDFs - no
            empty white page in front of them. */}
        {(!isTemplate || (payload.body || []).length > 0) && (
        <div ref={el => { docRef.current = el; pinchRef(el); }} data-sign-doc
          style={{ border: '1px solid var(--line)', borderRadius: 12, padding: isTemplate ? (narrow ? '20px 16px' : '30px 38px') : (narrow ? '10px 4px' : '24px 12px'), background: isTemplate ? '#fff' : 'var(--mist)', color: '#111827', overflowX: 'auto',
            ...(phoneBar ? { border: 'none', borderRadius: 0, margin: '0 -6px', padding: isTemplate ? '18px 14px' : '4px 0', background: isTemplate ? '#fff' : 'transparent' } : {}), ...pinchStyle }}>
          {isTemplate
            ? (payload.body || []).map(renderPara)
            : <PdfDoc url={payload.pdfUrl} zoom={zoom} onPageCount={countPages('main')} maxWidth={980 * zoom} links totalPages={docPages}
                renderOverlay={signingOverlay(payload.fields)} onPageSeen={notePageSeen} />}
        </div>
        )}
        {/* Packet documents - attached PDFs signed in the same session */}
        {(payload.documents || []).map((d, di) => d.details && detailsForm ? (
          // Their own answers, page 2 of the hiring packet: open fields, not a picture of them.
          <div key={di} data-details-form style={{ marginTop: 16 }}>
            <CountPages pages={d.pages || 1} onCount={countPages(di)} />
            {detailsForm}
          </div>
        ) : (
          <div key={di} style={{ marginTop: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', margin: '0 0 8px', display: 'flex', alignItems: 'center', gap: 6 }}>
              <FileText size={13} /> {d.name || `Document ${di + 2}`}
            </div>
            <div ref={pinchRef} data-sign-doc
              style={{ border: '1px solid var(--line)', borderRadius: 12, padding: narrow ? '10px 4px' : '24px 12px', background: 'var(--mist)', overflowX: 'auto',
                ...(phoneBar ? { border: 'none', borderRadius: 0, margin: '0 -6px', padding: '4px 0', background: 'transparent' } : {}), ...pinchStyle }}>
              <PdfDoc url={d.pdfUrl} zoom={zoom} maxWidth={980 * zoom} links onPageCount={countPages(di)}
                {...(docPages ? { firstPage: firstPageOf(di), totalPages: docPages } : {})} renderOverlay={signingOverlay(d.fields)} onPageSeen={notePageSeen} />
            </div>
          </div>
        ))}
      </div>

      {/* Who's-signed progress strip */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
        {(payload.parties || []).map((p, i) => {
          const m = PARTY_STATUS[p.status] || PARTY_STATUS.waiting;
          return (
            <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '5px 12px', borderRadius: 16, border: '1px solid var(--line)', color: m.fg, background: 'var(--card)' }}>
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: rcolor(i).solid, flexShrink: 0 }} />
              {p.status === 'signed' ? <CheckCircle size={12} /> : <Clock size={12} />}
              {p.name} · {m.label}
            </span>);
        })}
      </div>

      {/* The same finish, at the end of the document: a signer who reaches the
          last page should not have to scroll back to the top to submit it.
          Deliberately NOT pinned to the viewport - it belongs under the
          document, and appears when the signer gets there (Sagar, Sep 22
          2026). The tab is what follows them down the page. */}
      {payload.myTurn && (
        <div ref={endBarRef} data-end-bar style={{ marginTop: 14,
          display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
          background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12,
          padding: narrow ? '10px 12px calc(10px + env(safe-area-inset-bottom, 0px))' : '10px 16px',
          boxShadow: '0 -2px 10px rgba(0,0,0,0.08)' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: allDone ? 'hsl(var(--color-green))' : 'var(--muted)' }}>
            {actsNotSigns ? 'Nothing to fill in - this document is yours to review'
              : allDone ? 'All fields complete' : `${doneCount}/${required.length} fields`}
          </span>
          {!allDone && nextTask && (
            <button onClick={() => goTo(nextTask)}
              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'Inter,sans-serif',
                fontSize: 12, fontWeight: 700, color: 'var(--dk-amber-ink, #b45309)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              Go to {taskName(nextTask)} <ArrowRight size={12} />
            </button>
          )}
          <span style={{ flex: 1 }} />
          <button onClick={() => setDeclineOpen(true)} disabled={busy}
            style={{ background: 'none', border: 'none', color: 'var(--muted)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
            Decline
          </button>
          <button className="primary-btn" disabled={!canAct || busy} onClick={primaryAction}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7, opacity: canAct && !busy ? 1 : 0.5, fontSize: 13 }}>
            {busy ? <Spinner size={14} /> : <CheckCircle size={14} />} {primaryLabel}
          </button>
        </div>
      )}

      {moreOpen && (
        <Modal title="More" zIndex={1420} onClose={() => setMoreOpen(false)}>
          <div data-more-sheet>
            {!isTemplate && (
              <div style={moreRow}>
                <ZoomIn size={17} style={{ color: 'var(--muted)' }} />
                <span style={{ flex: 1 }}>Page Size{touch ? <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>or pinch the page</span> : null}</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{zoomControls}</span>
              </div>
            )}
            {(payload.copyUrl || copyApi) && (
              <button type="button" style={moreRow} disabled={!!copyBusy} onClick={() => { setMoreOpen(false); downloadDoc(); }}>
                <Download size={17} style={{ color: 'var(--muted)' }} /> <span style={{ flex: 1 }}>Download a Copy</span>
              </button>
            )}
            {!isTemplate && (
              <button type="button" style={moreRow} disabled={!!copyBusy} onClick={() => { setMoreOpen(false); printDoc(); }}>
                <Printer size={17} style={{ color: 'var(--muted)' }} /> <span style={{ flex: 1 }}>Print</span>
              </button>
            )}
            {historyApi && (
              <button type="button" style={moreRow} onClick={() => { setMoreOpen(false); setHistoryOpen(true); }}>
                <Clock size={17} style={{ color: 'var(--muted)' }} /> <span style={{ flex: 1 }}>History</span>
              </button>
            )}
            {paperApi && (
              <button type="button" style={moreRow} disabled={busy} onClick={() => { setMoreOpen(false); setPaperStep(1); }}>
                <FileText size={17} style={{ color: 'var(--muted)' }} /> <span style={{ flex: 1 }}>Sign on Paper</span>
              </button>
            )}
            <button type="button" style={moreRow} disabled={busy} onClick={() => { setMoreOpen(false); setDeclineOpen(true); }}>
              <XCircle size={17} style={{ color: 'var(--muted)' }} /> <span style={{ flex: 1 }}>Decline to Sign</span>
            </button>
            <div style={{ ...moreRow, flexWrap: 'wrap', cursor: 'default' }}>
              <ShieldCheck size={17} style={{ color: 'hsl(var(--color-green))' }} />
              <span style={{ flex: 1 }}>Consent recorded and identity verified</span>
              <ConsentDisclosures payload={payload} />
            </div>
            {(about || payload.message) && (
              <div data-more-about style={{ padding: '18px 2px 4px' }}>
                <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>About This Document</div>
                {payload.message && (
                  <p style={{ fontSize: 14, lineHeight: 1.6, margin: '0 0 12px', whiteSpace: 'pre-wrap' }}>{payload.message}</p>
                )}
                {about}
              </div>
            )}
          </div>
        </Modal>
      )}

      {padFor && <SignaturePad name={payload.myName} zIndex={1400} onClose={() => setPadFor('')}
        onAdopt={(s) => { setSig(s); setSignedBoxes(b => ({ ...b, [padFor]: true })); setPadFor(''); }} />}

      {declineOpen && declineModal}
      {paperStep > 0 && paperModal}
      {historyOpen && historyApi && (
        <HistoryPanel loadHistory={historyApi} zIndex={1450} onClose={() => setHistoryOpen(false)} />
      )}
    </div>
  );
}

// ── Internal signing - in-shell panel replacing the E-Sign tab content ────────
// Exported for the timesheet review panel, which opens the same signing
// screen for a timesheet envelope (TimesheetReviewPanel.jsx).
// `layer`: pass it when this screen sits in a high fixed layer of its own
// (see SigningDoc) so its popups open above it, not behind it.
export function SignModal({ partyId, onClose, onDone, toastOk, toastErr, layer = 0 }) {
  const outerLift = useContext(LayerLift);
  const [payload, setPayload] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState(false);   // CA: Report a Missed Break
  const [fieldError, setFieldError] = useState(null);  // a 422 naming one field - shown under it, not toasted
  const [boxRef, boxH] = useFillHeight();
  // Progress and Finish stand at this header's right (SigningDoc portals them
  // here), outside the panel that scrolls - never over the document.
  const [finishSlot, setFinishSlot] = useState(null);
  const narrow = useIsMobile('(max-width: 720px)');
  const load = useCallback(
    () => api.mySignRender(partyId).then(p => { setPayload(p); return p; }),
    [partyId]);
  useEffect(() => {
    load().catch(e => { toastErr(e?.message || 'Could not load the document.'); onClose(); });
  }, [partyId]);

  // An internal signer clears the same two gates an external one does. An
  // Entra session says who someone is; it does not say they consented to
  // electronic records, and the review asked for a code on EVERY signature.
  const gateApi = {
    consent:    ()        => api.mySignConsent(partyId, { agreed: true }),
    otpRequest: (channel) => api.mySignOtpRequest(partyId, { channel }),
    otpVerify:  (code)    => api.mySignOtpVerify(partyId, { code }),
  };

  async function submit(data) {
    setBusy(true);
    setFieldError(null);
    try {
      const r = await api.mySignSubmit(partyId, data);
      toastOk(r.status === 'completed' ? 'Signed - all parties done, document sealed.' : `Signed. Next: ${r.next}.`);
      onDone();
    } catch (e) {
      const d = e?.detail;
      if (d && typeof d === 'object' && !Array.isArray(d) && d.field) { setFieldError({ field: d.field, message: d.message || e.message }); setBusy(false); return; }
      // A 403 here is a timed-out code: ask again, and the code step comes
      // back over the document with what was filled in kept.
      if (e?.status === 403 && (await load().catch(() => null))?.gate) { setBusy(false); return; }
      toastErr(e?.message || 'Could not sign.'); setBusy(false);
    }
  }
  // Approvers and certified-delivery recipients do not sign - they act, and
  // the envelope advances exactly the same way.
  async function act(data) {
    setBusy(true);
    try {
      const r = await api.mySignAct(partyId, data);
      toastOk(r.status === 'completed' ? 'Recorded - all parties done, document sealed.'
        : `Recorded. Next: ${r.next}.`);
      onDone();
    } catch (e) {
      if (e?.status === 403 && (await load().catch(() => null))?.gate) { setBusy(false); return; }
      toastErr(e?.message || 'Could not record that.'); setBusy(false);
    }
  }
  async function decline(reason) {
    setBusy(true);
    try { await api.mySignDecline(partyId, { reason }); toastOk('Declined.'); onDone(); }
    catch (e) { toastErr(e?.message || 'Could not decline.'); setBusy(false); }
  }
  const uploadApi = (fieldId, file) => {
    const fd = new FormData();
    fd.append('field_id', fieldId);
    fd.append('file', file);
    return api.mySignUpload(partyId, fd);
  };
  const historyApi = useCallback(() => api.mySignHistory(partyId), [partyId]);
  const saveApi = useCallback((field_values, opts) => api.mySignProgress(partyId, { field_values }, opts), [partyId]);

  return (
    <LayerLift.Provider value={Math.max(layer, outerLift)}>
    <div ref={boxRef} style={{ ...fillPanelStyle(boxH), ...SIGN_GREEN }}>
      <div style={{ padding: narrow ? '10px 12px' : '12px 22px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: narrow ? 8 : 12, background: 'var(--card)', flexShrink: 0 }}>
        <button className="secondary-btn" onClick={onClose} aria-label="Back" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, flexShrink: 0 }}><ChevronLeft size={14} />{!narrow && ' Back'}</button>
        {!narrow && <FileSignature size={18} style={{ color: 'var(--pine)', flexShrink: 0 }} />}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 800, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{payload?.title || 'Loading…'}</div>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>Review &amp; sign</div>
        </div>
        <div ref={setFinishSlot} data-finish-slot style={{ flexShrink: 0 }} />
      </div>
      <div style={{ overflowY: 'auto', flex: 1, padding: '20px clamp(8px, 5vw, 60px)' }}>
        <div style={{ maxWidth: 1180, margin: '0 auto' }}>
          {!payload
            ? <LoadingState />
            : <SigningDoc payload={payload} busy={busy} onSubmit={submit} onAct={act} onDecline={decline}
                gateApi={gateApi} onCleared={() => load().catch(() => {})} uploadApi={uploadApi}
                historyApi={historyApi} saveApi={saveApi} fieldError={fieldError} layer={layer} finishSlot={finishSlot}
                onReportBreak={payload.breakAttestation?.reviewId && payload.breakAttestation.canReport !== false
                  ? () => setReporting(true) : undefined} />}
          {/* CA-rule staff: Report a Missed Break instead of signing - the
              time sheet goes back to the manager and signing closes. */}
          {reporting && payload?.breakAttestation && (
            <BreakAttestModal reviewId={payload.breakAttestation.reviewId} attestation={payload.breakAttestation}
              toastErr={toastErr} onClose={() => setReporting(false)}
              onSentBack={() => {
                setReporting(false);
                toastOk('Sent back to your manager to add the premium pay.');
                window.dispatchEvent(new CustomEvent('nexus:timesheet-review-changed'));
                onDone();
              }} />
          )}
        </div>
      </div>
    </div>
    </LayerLift.Provider>
  );
}

// ── Template editor - human block editor, no raw tokens to type ───────────────
// The body is edited as BLOCKS (paragraphs + visual field rows) and serialized
// back to the same paragraph/token format the backend already understands.
// Templates can also carry ATTACHED PDFs (handbook, policies…) with fields
// placed once here - every send bundles them into one signed packet.

const FRIENDLY_MERGE = {
  first_name: 'First name', last_name: 'Last name', full_name: 'Full name',
  email: 'Email', job_title: 'Job title', department: 'Department',
  start_date: 'Start date', salary: 'Salary', company: 'Company',
  company_legal: 'Company legal name', company_address: 'Company address',
  signatory: 'Company signatory', manager: 'Manager', today: "Today's date",
};
const BLOCK_ONLY_RE = /^\[\[(sign|initials|date|text|check):([a-z0-9_]+)(?::([^\]]*))?\]\]$/;

const parseBlocks = (body) => (body || []).map(para => {
  const m = String(para).trim().match(BLOCK_ONLY_RE);
  return m ? { type: m[1], role: m[2], label: m[3] || '' } : { type: 'para', text: String(para) };
});
const blocksToBody = (blocks) => blocks
  .map(b => b.type === 'para' ? b.text
    : `[[${b.type}:${b.role}${(b.type === 'check' || b.type === 'text') ? `:${b.label || ''}` : ''}]]`)
  .filter(s => String(s).trim());

// Paragraphs edit in place on the paper as contentEditable text; {{merge}}
// tokens display as friendly non-editable chips ("Full name") and serialize
// back to the exact same token format the backend understands.
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const chipEl = (k) => {
  const span = document.createElement('span');
  span.className = 'tpl-chip'; span.contentEditable = 'false'; span.dataset.k = k;
  span.textContent = FRIENDLY_MERGE[k] || k;
  return span;
};
const paraToHtml = (text) => String(text || '').split('\n').map(line =>
  line.split(/(\{\{\w+\}\})/).map(part => {
    const m = part.match(/^\{\{(\w+)\}\}$/);
    return m ? chipEl(m[1]).outerHTML : escHtml(part);
  }).join('')
).join('<br>');
function paraFromDom(root) {
  let out = '';
  const walk = (n) => {
    for (const ch of n.childNodes) {
      if (ch.nodeType === 3) { out += ch.textContent; continue; }
      if (ch.nodeType !== 1) continue;
      if (ch.tagName === 'BR') { out += '\n'; continue; }
      if (ch.dataset?.k) { out += `{{${ch.dataset.k}}}`; continue; }
      if (/^(DIV|P)$/.test(ch.tagName) && out && !out.endsWith('\n')) out += '\n';
      walk(ch);
    }
  };
  walk(root);
  return out;
}
function MergePara({ text, onChange, onFocus, innerRef }) {
  const ref = useRef(null);
  // Push external changes (mount, block reorder) into the DOM. Layout effect +
  // focus guard: a passive effect can flush DURING the next keystroke and see
  // DOM that is newer than the prop, and rewriting then would eat the keystroke
  // and collapse the caret. While the user is typing here, the DOM is truth.
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    if (document.activeElement === el) return;
    if (paraFromDom(el) !== String(text || '')) el.innerHTML = paraToHtml(text);
  }, [text]);
  return (
    <div ref={el => { ref.current = el; innerRef?.(el); }}
      className="tpl-para tpl-rich" contentEditable suppressContentEditableWarning
      data-ph="Write a paragraph…" onFocus={onFocus}
      onInput={() => onChange(paraFromDom(ref.current))}
      onPaste={e => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); }}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); document.execCommand('insertLineBreak'); } }} />
  );
}

// Place fields on an attached PDF - same interaction as the send wizard's
// editor, but saved onto the template so every send reuses the placement.
export function AttachmentPlacer({ attachment, roles, onSave, onClose, toastErr }) {
  const [url, setUrl] = useState('');
  const [fields, setFields] = useState(attachment.fields || []);
  const [initialFields] = useState(() => JSON.stringify(attachment.fields || []));
  const [activeRole, setActiveRole] = useState(0);
  const hand = useFieldInHand(FIELD_META);   // a field is placed only once picked up
  const [optsFor, setOptsFor] = useState(null);   // field id whose options are being edited
  const [labelFor, setLabelFor] = useState(null); // upload field whose label is being edited
  const [mergeFor, setMergeFor] = useState(null); // offer field whose value is being picked
  const dragState = useRef(null);
  const [liftId, setLiftId] = useState(null);   // the field in hand: lifted with a shadow

  useEffect(() => {
    api.getSignAttachmentUrl(attachment.path).then(r => setUrl(r.url))
      .catch(e => { toastErr(e?.message || 'Could not load the PDF.'); onClose(); });
  }, [attachment.path]);

  const roleKey = (i) => roles[i]?.key || roles[0]?.key || 'employee';
  function place(page, x, y, type) {
    const meta = FIELD_META[type] || FIELD_META.sign;
    const id = `a${Date.now()}`;
    setFields(fs => [...fs, { id, role: meta.merge ? '' : roleKey(activeRole), type, page,
      x: Math.min(0.98 - meta.w, Math.max(0, x - meta.w / 2)),
      y: Math.min(0.98 - meta.h, Math.max(0, y - meta.h / 2)), w: meta.w, h: meta.h, required: !meta.merge,
      ...(meta.opts ? { options: ['Option 1', 'Option 2'] } : {}),
      ...(meta.merge ? { merge: 'salary' } : {}) }]);
    if (meta.opts) setOptsFor(id); // choices matter more than position - edit them right away
    if (meta.merge) setMergeFor(id);
  }
  // One move per frame (motion pass, 11/03/2026): a modern mouse reports
  // 500-1000 moves a second, and re-rendering the document for each one made
  // a dragged field trail the pointer. The last position always lands.
  const moveField = useCallback((s) => {
    const dx = (s.x - s.startX) / s.rect.width, dy = (s.y - s.startY) / s.rect.height;
    setFields(fs => fs.map(f => f.id !== s.fieldId ? f
      : s.mode === 'move'
        ? { ...f, x: Math.min(0.99 - f.w, Math.max(0, s.orig.x + dx)), y: Math.min(0.99 - f.h, Math.max(0, s.orig.y + dy)) }
        : { ...f, w: Math.min(0.9, Math.max(0.02, s.orig.w + dx)), h: Math.min(0.4, Math.max(0.012, s.orig.h + dy)) }));
  }, []);
  const onDrag = useCallback((e) => {
    const s = dragState.current; if (!s) return;
    s.x = e.clientX; s.y = e.clientY;
    if (!s.raf) s.raf = requestAnimationFrame(() => { s.raf = 0; if (dragState.current === s) moveField(s); });
  }, [moveField]);
  const endDrag = useCallback(() => {
    const s = dragState.current;
    if (s?.raf) { cancelAnimationFrame(s.raf); s.raf = 0; moveField(s); }
    dragState.current = null; setLiftId(null);
    window.removeEventListener('pointermove', onDrag);
  }, [onDrag, moveField]);
  const startDrag = (e, f, mode) => {
    e.stopPropagation(); e.preventDefault();
    const pageEl = e.currentTarget.closest('[data-atpage]'); if (!pageEl) return;
    dragState.current = { fieldId: f.id, mode, rect: pageEl.getBoundingClientRect(), startX: e.clientX, startY: e.clientY, orig: { ...f } };
    setLiftId(f.id);
    window.addEventListener('pointermove', onDrag);
    window.addEventListener('pointerup', endDrag, { once: true });
  };
  const roleIdx = (key) => Math.max(0, roles.findIndex(r => r.key === key));
  const overlay = (pageIdx) => (
    <div data-atpage {...hand.pageProps(pageIdx, place)} style={{ position: 'absolute', inset: 0, ...hand.pageProps(pageIdx, place).style }}
      onDragOver={e => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); const t = e.dataTransfer.getData('field'); if (t) { const r = e.currentTarget.getBoundingClientRect(); place(pageIdx, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, t); } }}>
      {fields.filter(f => f.page === pageIdx).map(f => {
        const M = FIELD_META[f.type];
        const c = M.merge ? MERGE_COLOR : rcolor(roleIdx(f.role));
        return (
          <div key={f.id} onPointerDown={(e) => startDrag(e, f, 'move')} onClick={e => e.stopPropagation()}
            style={{ position: 'absolute', left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%`,
              border: `2px ${M.merge ? 'dashed' : 'solid'} ${c.solid}`, background: c.soft, borderRadius: 5, cursor: liftId === f.id ? 'grabbing' : 'grab', touchAction: 'none',
              boxShadow: liftId === f.id ? '0 8px 22px rgba(17,24,39,0.20)' : 'none', zIndex: liftId === f.id ? 2 : undefined, transition: 'box-shadow var(--dur-xs) var(--ease-out)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Inter,sans-serif' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: c.solid, display: 'inline-flex', alignItems: 'center', gap: 4, pointerEvents: 'none', whiteSpace: 'nowrap', overflow: 'hidden' }}>
              <M.Icon size={10} /> {M.merge ? (MERGE_LABEL[f.merge] || 'Offer Field') : ((M.labeled && f.label) || M.label)}
            </span>
            {(M.opts || M.labeled || M.merge) && (
              <button onPointerDown={e => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); (M.merge ? setMergeFor : M.labeled ? setLabelFor : setOptsFor)(f.id); }}
                title={M.merge ? `Prints ${MERGE_LABEL[f.merge] || 'an offer value'} - click to change`
                  : M.labeled ? (f.label ? `"${f.label}" - click to edit` : 'Name this attachment')
                  : `Edit choices (${(f.options || []).length})`}
                style={{ position: 'absolute', top: -9, right: 12, width: 18, height: 18, borderRadius: '50%', background: '#fff', color: c.solid, border: `2px solid ${c.solid}`, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}>
                <Pencil size={9} />
              </button>
            )}
            <button onPointerDown={e => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); setFields(fs => fs.filter(x => x.id !== f.id)); }}
              style={{ position: 'absolute', top: -9, right: -9, width: 18, height: 18, borderRadius: '50%', background: c.solid, color: '#fff', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}>
              <X size={11} />
            </button>
            <span onPointerDown={(e) => startDrag(e, f, 'resize')}
              style={{ position: 'absolute', bottom: -6, right: -6, width: 12, height: 12, borderRadius: 3, background: '#fff', border: `2px solid ${c.solid}`, cursor: 'nwse-resize', touchAction: 'none' }} />
          </div>
        );
      })}
      {hand.ghostOn(pageIdx, (hand.inHand && FIELD_META[hand.inHand]?.merge ? MERGE_COLOR : rcolor(activeRole)).solid)}
    </div>
  );

  // A workspace sheet, most of the screen wide. The Modal closes on an outside
  // click and on Escape; with fields moved, added or removed those ask first
  // (Save Changes saves the fields), so a stray click never loses placements.
  return (
    <>
    <Modal zIndex={1350} width={1400} onClose={onClose}
      isDirty={JSON.stringify(fields) !== initialFields} onSave={() => { onSave(fields); onClose(); }}
      title={(
        <span style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <FileText size={16} style={{ color: 'var(--pine)', flexShrink: 0 }} />
          <span style={{ minWidth: 0 }}>
            <span style={{ display: 'block', fontWeight: 800, fontSize: 14, overflowWrap: 'anywhere' }}>{attachment.name}</span>
            <span style={{ display: 'block', fontSize: 11, fontWeight: 400, color: 'var(--muted)' }}>Signing template · place the fields once, every send reuses them</span>
          </span>
        </span>
      )}
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close()} style={{ fontSize: 13 }}>Cancel</button>
          <button className="primary-btn" onClick={() => { onSave(fields); close(); }} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <CheckCircle size={13} /> Save Fields
          </button>
        </>
      )}>
      {/* The three columns take the whole body edge to edge (the negative
          margin undoes the Modal's 20px padding); each column scrolls itself. */}
      <div style={{ flex: '1 1 auto', display: 'flex', minHeight: 0, margin: -20, background: 'var(--bg, #f3f4f6)' }}>
        <div style={{ width: 180, borderRight: '1px solid var(--line)', background: 'var(--card)', padding: '14px 12px', flexShrink: 0, overflowY: 'auto' }}>
          <label style={FL}>Included Documents</label>
          <div style={{ border: '1.5px solid var(--pine)', borderRadius: 10, padding: '14px 10px', textAlign: 'center', background: 'var(--mist)' }}>
            <FileText size={26} style={{ color: 'var(--pine)' }} />
            <div style={{ fontSize: 12, fontWeight: 700, marginTop: 6, wordBreak: 'break-word' }}>{attachment.name}</div>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>{attachment.pages || '–'} page{attachment.pages === 1 ? '' : 's'}</div>
          </div>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '26px 20px', minWidth: 0 }}>
          {url ? <PdfDoc url={url} renderOverlay={overlay} />
               : <LoadingState />}
        </div>
        <FieldsPanel recipients={roles.map((r, i) => ({ label: r.label || r.key, sub: `Signs ${_ord(i + 1)}`, color: rcolor(i) }))}
          activeIdx={activeRole} onPick={setActiveRole} offerFields
          activeType={hand.inHand} setActiveType={hand.pick} placed={fields.length} />
      </div>
    </Modal>
      {mergeFor && fields.find(f => f.id === mergeFor) && (
        <MergeFieldModal field={fields.find(f => f.id === mergeFor)} onClose={() => setMergeFor(null)}
          onSave={(merge) => setFields(fs => fs.map(f => f.id === mergeFor ? { ...f, merge } : f))} />
      )}
      {labelFor && fields.find(f => f.id === labelFor) && (
        <FieldLabelModal field={fields.find(f => f.id === labelFor)} onClose={() => setLabelFor(null)}
          onSave={(patch) => setFields(fs => fs.map(f => f.id === labelFor ? { ...f, ...patch } : f))} />
      )}
      {optsFor && fields.find(f => f.id === optsFor) && (
        <FieldOptionsModal field={fields.find(f => f.id === optsFor)} onClose={() => setOptsFor(null)}
          onSave={(options) => setFields(fs => fs.map(f => f.id === optsFor ? { ...f, options } : f))} />
      )}
    </>
  );
}

// The legacy signing-template editor used to live here. Nexus Sign no
// longer has a Templates tab - templates are authored in the Templates
// module, the only place with variables, versioning and Word import - so
// nothing could open it any more (Sagar, Sep 22 2026).


// ── Send wizard - in-shell, DocuSign-style: Doc → Recipients → Fields → Send ──
/** The company a new envelope defaults to: the SENDER's own company from their
 *  People record, else Greens Global, else whatever is first. It used to be
 *  simply the first entity - alphabetically "Aarav Construction" - so every
 *  request went out under a sister company unless someone noticed and changed
 *  it (Sagar, Sep 19). Exported for the unit test. */
export function defaultSendEntityId(entities, employees, senderEmail) {
  const list = entities || [];
  const me = (senderEmail || '').toLowerCase();
  const mine = me && (employees || []).find((e) => (e.workEmail || '').toLowerCase() === me);
  if (mine?.company && list.some((en) => en.id === mine.company)) return mine.company;
  const greens = list.find((en) => /^greens global\b/i.test((en.name || '').trim()));
  return greens?.id || list[0]?.id || '';
}

/** Everything a template asks a human for, in the order the form shows them:
 *  its typed field definitions, then any {{token}} in its text that has no
 *  definition. A template typed by hand, pasted, or imported from Word carries
 *  tokens but no defs - those were never asked for, so the generated document
 *  went out saying "Dear {{full_name}}" (Sagar, Sep 21 2026). Signature /
 *  initials / image / file are placed on the document, never typed, and
 *  `tokens` (computed server-side, documents._template_tokens) already leaves
 *  out the self-filling ones (today, template.*).
 *
 *  Every answer is optional: a field left blank is filled from the person in
 *  About and the selected Company when the document is generated. */
/** A number typed as ten bare digits is ambiguous - 9876543210 is a valid
 *  Indian mobile AND a plausible North American one - and the server has to
 *  assume a country for it (sentdm.normalize_phone). Rather than guess on the
 *  person's behalf and text a verification code to a stranger in another
 *  country, the field asks for the country code (Sagar, Sep 22 2026). */
export function needsCountryCode(phone) {
  const s = String(phone || '').trim();
  if (!s || s.startsWith('+')) return false;
  return s.replace(/\D/g, '').length >= 10;
}

// A teammate's own country, for a mobile typed without its code; '' (the US) for anyone else.
const partyCountry = (party, employees) => {
  const email = String(party?.email || '').trim().toLowerCase();
  const e = email && (employees || []).find((x) => (x.workEmail || '').toLowerCase() === email);
  return (e && (e.workCountry || e.country)) || '';
};

const COUNTRY_CODE_HINT = 'Add the country code, e.g. +1 949 400 3330 or +91 98765 43210.';

function PhoneHint({ phone }) {
  if (!needsCountryCode(phone)) return null;
  return (
    <p style={{ margin: '4px 0 0', fontSize: 11, color: 'hsl(var(--color-amber, 38 92% 40%))' }}>
      {COUNTRY_CODE_HINT}
    </p>
  );
}

export function templateAskFields(t) {
  const prettyLabel = (token) => token.replace(/[._]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  // What the document will be made from: the published fields (Neil, 10/31/2026).
  const fields = t?.releasedFieldDefs || t?.fieldDefs || [];
  const defs = fields.filter(fd => !RESERVED_FIELD_TYPES.includes(fd.type));
  const declared = new Set(fields.map(fd => fd.token));
  const loose = (t?.tokens || []).filter(tk => !declared.has(tk))
    .map(tk => ({ token: tk, label: prettyLabel(tk), type: 'text' }));
  return [...defs, ...loose];
}

// GET /documents/{id}/signing-pdf -> what the send wizard holds: the File, one
// recipient per signer the blocks name (fields belong to people through _rk,
// never to a typed role string), and the fields re-pointed at those people.
function signingPdfToWizard(out, newRk) {
  const bytes = Uint8Array.from(atob(out?.pdf || ''), c => c.charCodeAt(0));
  const file = new File([bytes], out?.fileName || 'document.pdf', { type: 'application/pdf' });
  const rk = {};
  const parties = (out?.roles || []).map(r => {
    rk[r.key] = newRk();
    return { _rk: rk[r.key], name: '', email: '', kind: 'internal', party_role: 'signer',
             access_code: '', phone: '', roleLabel: r.label || r.key };
  });
  const fields = (out?.fields || []).filter(f => rk[f.role]).map(f => ({ ...f, role: rk[f.role] }));
  return { file, fields, parties };
}

function SendWizard({ templates, employees, entities, prefill, onPrefillConsumed, onClose, onSent, toastOk, toastErr }) {
  const { myEmail } = useRole() || {};
  const [boxRef, boxH] = useFillHeight();
  const isMobile = useIsMobile();
  const underWide = useIsMobile('(max-width: 1599px)');
  const roomyBar = !isMobile && !underWide;   // room for the "what is left" line beside Send
  // Resuming a draft: the wizard's own state, as it was saved. Everything
  // below reads `dr` for its initial value, so a resumed draft opens exactly
  // where it was left (Sagar, Sep 22 2026).
  const dr = prefill?.draft?.payload || null;
  const [draftId, setDraftId] = useState(prefill?.draft?.id || '');
  const [step, setStep] = useState(0);
  const [stepDir, setStepDir] = useState(1);   // +1 forward, -1 back: the side the next step slides in from
  const stepRef = useRef(null);
  useSwapIn(stepRef, step, 14 * stepDir);
  // Excluded-record acknowledgment (ESIGN 15 U.S.C. 7003 / Cal. Civ. Code
  // 1633.3). The list comes from the server so this checklist and the
  // guardrail that enforces it can never drift apart.
  const [excludedAck, setExcludedAck] = useState(false);
  const [excludedOpen, setExcludedOpen] = useState(false);
  const [excludedCats, setExcludedCats] = useState([]);
  // Document class drives the HARD block (the server refuses a class the law
  // does not allow); governing law routes the signer's consent flow.
  const [docClasses, setDocClasses] = useState([]);
  const [documentClass, setDocumentClass] = useState(prefill?.draft?.payload?.documentClass || '');
  // Empty = not tied to one jurisdiction, and that is the default. The
  // certificate then cites ESIGN and UETA generally, which is accurate without
  // anyone choosing; a sender with an actual governing-law clause names it.
  const [governingLaw, setGoverningLaw] = useState(prefill?.draft?.payload?.governingLaw || '');
  useEffect(() => { api.getEsignExcludedCategories().then(setExcludedCats).catch(() => setExcludedCats([])); }, []);
  useEffect(() => { api.getEsignDocumentClasses().then(setDocClasses).catch(() => setDocClasses([])); }, []);
  const pickedClass = docClasses.find(c => c.code === documentClass);
  const classBlocked = !!pickedClass && !pickedClass.electronicPermitted;
  const [source, setSource] = useState(dr ? (dr.source || '') : (prefill?.source === 'pdf' ? 'pdf' : (prefill ? 'template' : '')));
  const [templateId, setTemplateId] = useState(dr?.templateId || '');
  const [file, setFile] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [subjectId, setSubjectId] = useState(dr?.subjectId || (prefill?.candidateId ? `c:${prefill.candidateId}` : ''));
  const [candidates, setCandidates] = useState([]);
  // The About picker's rows: employees then candidates not yet hired, each
  // keyed for the people picker by work email (so the photo shows) or by its
  // subject id; `key` is the subject id the envelope saves.
  const subjectRows = useMemo(() => {
    const seen = new Set();
    const rows = [];
    for (const e of employees) {
      let email = (e.workEmail || '').toLowerCase();
      if (!email || seen.has(email)) email = `e:${e.id}`.toLowerCase();
      seen.add(email);
      rows.push({ key: `e:${e.id}`, email, name: `${e.firstName || ''} ${e.lastName || ''}`.trim() || email });
    }
    for (const c of candidates) {
      if (c.employeeId) continue;
      rows.push({ key: `c:${c.id}`, email: `c:${c.id}`.toLowerCase(), name: `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'Candidate' });
    }
    return rows;
  }, [employees, candidates]);
  // A resumed draft or a Send Again keeps the company it was started for.
  const [entityId, setEntityIdRaw] = useState(() => dr?.entityId || defaultSendEntityId(entities, employees, myEmail));
  // Entities and employees arrive asynchronously (react-query / a separate
  // fetch), so the first render often has neither. Keep applying the default
  // as they land - until the sender picks a company themselves.
  const entityTouched = useRef(!!dr?.entityId);
  const setEntityId = (id) => { entityTouched.current = true; setEntityIdRaw(id); };
  useEffect(() => {
    if (entityTouched.current) return;
    const d = defaultSendEntityId(entities, employees, myEmail);
    if (d) setEntityIdRaw(d);
  }, [entities, employees, myEmail]);
  const [title, setTitle] = useState(dr?.title || prefill?.title || '');
  const [message, setMessage] = useState(dr?.message || '');
  const [expiresOn, setExpiresOn] = useState(dr?.expiresOn || '');
  const [routing, setRouting] = useState(dr?.routing || 'sequential');   // sequential | parallel
  const [merge, setMerge] = useState(dr?.merge || {});
  const [parties, setParties] = useState(dr?.parties?.map(p => ({ ...p })) || prefill?.parties?.map(p => ({ ...p })) || []);
  const [tried, setTried] = useState(false);   // Next was pressed with a recipient missing something
  const [busy, setBusy] = useState(false);
  // Field editor state (pdf mode)
  const [fields, setFields] = useState(dr?.fields || []);
  const [activeRecipient, setActiveRecipient] = useState(0); // index into signerParties
  const hand = useFieldInHand(FIELD_META);   // a field is placed only once picked up (B1)
  const [zoom, setZoom] = useState(1);
  const [pdfEditOpen, setPdfEditOpen] = useState(false);
  const [optsFor, setOptsFor] = useState(null);   // field id whose options are being edited
  const [labelFor, setLabelFor] = useState(null); // upload field whose label is being edited
  const dragState = useRef(null);   // {fieldId, mode:'move'|'resize', rect, startX, startY, orig}
  const [liftId, setLiftId] = useState(null);   // the field in hand: lifted with a shadow
  // Stable per-party field keys - survive removal/reorder. A resumed draft or a
  // Send Again arrives with keys already in use (p1, p2...): start past them,
  // or the next signer added would take p1 and with it the first signer's fields.
  const rkCounter = useRef((dr?.parties || []).reduce((top, p) => Math.max(top, Number(/^p(\d+)$/.exec(p?._rk || '')?.[1]) || 0), 0));
  const [pageInView, setPageInView] = useState({ page: 1, pages: 0 });
  // Send To Many (Neil, 12/01/2026): the same document and fields to a list
  // of people, one envelope each. `people` is the list; the one signer left
  // in `parties` stands for Each Person and owns the fields.
  const [sendMode, setSendMode] = useState(dr?.sendMode === 'many' ? 'many' : 'one');
  const [people, setPeople] = useState(dr?.people || []);
  const [progress, setProgress] = useState(null);   // { at, of } while the envelopes go out
  // Suggested Fields (12/01/2026): the signature lines the PDF's own text has
  // (esign/suggestFields.js), one block a signer. `used` blocks are placed;
  // `ids` are the fields that came from them, so Undo takes back only those.
  const [suggest, setSuggest] = useState(null);
  const suggestFor = useRef(null);

  useEffect(() => { api.getCandidates().then(setCandidates).catch(() => setCandidates([])); }, []);
  // The source PDF of a resumed draft. Fetched, not re-generated: the field
  // coordinates were placed on THAT file, so anything else would move them.
  useEffect(() => {
    const d = prefill?.draft;
    if (!d?.id || !d.hasFile) return;
    api.signDraftFile(d.id)
      .then(({ blob, filename }) => setFile(new File([blob], filename || d.fileName || 'document.pdf',
        { type: 'application/pdf' })))
      .catch(() => toastErr('Could not reopen the document this draft was built on.'));
  }, [prefill?.draft?.id]);

  // Saving is deliberately manual and explicit. An autosave would litter the
  // Drafts tab with every wizard anyone ever opened and closed.
  const [savingDraft, setSavingDraft] = useState(false);
  async function saveDraft() {
    setSavingDraft(true);
    try {
      const form = new FormData();
      if (draftId) form.append('id', draftId);
      form.append('payload', JSON.stringify({
        source, templateId, subjectId, entityId, title, message, expiresOn,
        routing, merge, parties, fields, excludedAck, documentClass, governingLaw, sendMode, people,
      }));
      if (file) form.append('file', file);
      const saved = await api.saveSignDraft(form);
      setDraftId(saved.id);
      toastOk(`Draft saved - pick it up from the Drafts tab.`);
      onClose();
    } catch (e) {
      toastErr(e?.message || 'Could not save that draft.');
    }
    setSavingDraft(false);
  }
  // The X asks once anything has been done (B4, 12/10/2026): it used to throw
  // the file, the people and every placed field away on one click. Save as
  // Draft is the ordinary Save Draft; Escape is Keep Editing.
  const started = !!(file || templateId || fields.length || people.length || message.trim()
    || parties.some(p => String(p.name || '').trim() || String(p.email || '').trim()));
  async function requestClose() {
    if (!started || busy) { if (!busy) onClose(); return; }
    const answer = await dialog.confirm('Save it as a draft to finish later from the Drafts tab, or discard the document, the recipients and the fields placed so far.', {
      title: 'Close This Envelope?', confirmText: 'Save as Draft', extraText: 'Discard', cancelText: 'Keep Editing',
    });
    if (answer === true) saveDraft();
    else if (answer === 'extra') onClose();
  }
  const draftBtn = (
    <button className="secondary-btn" onClick={saveDraft} disabled={savingDraft || busy}
      title="Keep this and finish it later"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, flexShrink: 0 }}>
      {savingDraft ? <Spinner size={13} /> : <Save size={13} />}
      Save Draft
    </button>
  );

  const tpl = templates.find(t => t.id === templateId);
  const isPdf = source === 'pdf';
  // "No fields to place" - a CC, an approver and a certified-delivery
  // recipient all receive the document without signing it, so none of them
  // gets a signature field or a recipient color.
  const NON_SIGNING_ROLES = ['cc', 'approver', 'certified_delivery'];
  const isCC = (p) => NON_SIGNING_ROLES.includes(p.party_role || 'signer');
  // What a recipient still needs before Next: a name, then an email.
  const partyGap = (p) => (!String(p.name || '').trim() ? 'name'
    : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p.email || '').trim()) ? 'email' : '');
  // Signers with their party-array index (colors key off the array index)
  const signerParties = parties.map((p, i) => ({ p, i })).filter(x => !isCC(x.p));

  // PDF-mode recipients get invisible auto role keys - fields belong to PEOPLE,
  // not typed role strings (the v1 mistake). The key (_rk) is assigned once at
  // add time and never re-derived from position, so removing a recipient can't
  // silently re-point everyone else's fields.
  const withRoles = parties.map((p, i) => ({
    ...p,
    role_key: isCC(p) ? (p._rk || `cc${i + 1}`) : (isPdf ? p._rk : p.role_key),
    ordinal: i + 1,
  }));

  const mergeTokens = useMemo(() => {
    if (!tpl) return [];
    const found = new Set();
    for (const para of tpl.body || []) for (const m of String(para).matchAll(MERGE_RE)) found.add(m[1]);
    found.delete('today');
    return [...found];
  }, [tpl]);

  // Client-side merge preview (the server is authoritative at send)
  const previewMerge = useMemo(() => {
    const d = { today: new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) };
    const emp = subjectId.startsWith('e:') ? employees.find(x => x.id === subjectId.slice(2)) : null;
    const cand = subjectId.startsWith('c:') ? candidates.find(x => x.id === subjectId.slice(2)) : null;
    const en = entities.find(x => x.id === entityId);
    if (emp) Object.assign(d, { first_name: emp.firstName, last_name: emp.lastName, full_name: `${emp.firstName} ${emp.lastName}`.trim(), email: emp.workEmail || emp.personalEmail, job_title: emp.jobTitle, department: emp.department, start_date: emp.startDate, manager: emp.managerEmail });
    if (cand) Object.assign(d, { first_name: cand.firstName, last_name: cand.lastName, full_name: `${cand.firstName} ${cand.lastName}`.trim(), email: cand.email, job_title: cand.roleTitle, department: cand.department, start_date: cand.expectedStart });
    if (en) Object.assign(d, { company: en.name, company_legal: en.legalName || en.name, company_address: en.physicalAddress || en.registeredAddress, signatory: en.signatory });
    for (const [k, v] of Object.entries(merge)) if (String(v).trim()) d[k] = v;
    Object.keys(d).forEach(k => { if (!d[k]) delete d[k]; });
    return d;
  }, [subjectId, entityId, merge, employees, candidates, entities]);

  function pickTemplate(t) {
    setTemplateId(t.id); setSource('template'); setTitle(t.name);
    setParties(prev => (t.roles || []).map(r => {
      // Preserve anything the user already typed for this role, then prefill,
      // then blank - re-clicking a template (or picking another) must not wipe
      // recipient names/emails/CCs/access codes entered at the next step.
      const kept = prefill?.parties?.find(p => p.role_key === r.key);
      const existing = prev.find(p => p.role_key === r.key);
      return { party_role: 'signer', access_code: '', phone: '', name: '', email: '', kind: 'internal',
               ...(kept || {}), ...(existing || {}), role_key: r.key, roleLabel: r.label || r.key };
    }));
  }
  // The Documents template library, most-used first. Nexus Sign selects from
  // it; it never manages it (requirement 25).
  const [docTemplates, setDocTemplates] = useState(null);
  const [tplQuery, setTplQuery] = useState('');
  const [docTemplateId, setDocTemplateId] = useState('');
  const [generating, setGenerating] = useState('');
  useEffect(() => {
    api.getDocTemplates({ status: 'active', sort: 'usage' })
      .then(setDocTemplates).catch(() => setDocTemplates([]));
  }, []);
  const shownDocTemplates = useMemo(() => {
    const q = tplQuery.trim().toLowerCase();
    // A field form (an inspection, a Near Miss report) is filled from
    // Workday's Fill a Form, never sent for signature (B9, 12/10/2026).
    const all = (docTemplates || []).filter(t => (t.docType || 'document') !== 'form' && !t.isPdf);
    if (!q) return all.slice(0, 12);       // the most-used handful, not all 60
    return all.filter(t => t.name.toLowerCase().includes(q)
                        || (t.department || '').toLowerCase().includes(q)
                        || (t.category || '').toLowerCase().includes(q));
  }, [docTemplates, tplQuery]);

  // Picking a template GENERATES the document from it and sends that - the
  // same path Documents' own "Send for Signature" takes, so there is one
  // generation engine and one set of approved language. Recipients are
  // pre-filled from the template's default signers.
  // Picking a template with variables opens its form HERE. Sending someone to
  // another tab to fill it in and come back is not a flow, it is a detour -
  // and the inputs are the shared TypedFieldInput/validateFieldValue the
  // Documents wizard uses, so this is the same form, not a second one.
  const [pendingTpl, setPendingTpl] = useState(null);
  const [fillValues, setFillValues] = useState({});
  const [fillErrors, setFillErrors] = useState({});
  const askableFields = templateAskFields;

  const pickDocTemplate = async (t) => {
    if (generating) return;
    const fields = askableFields(t);
    if (fields.length) {
      setPendingTpl(t);
      setFillErrors({});
      // Defaults the template already carries, so common values are pre-filled.
      setFillValues(Object.fromEntries(fields.map(fd => [fd.token, fd.default || ''])));
      return;
    }
    await generateFromTemplate(t, {});
  };

  const submitTemplateFill = async () => {
    const t = pendingTpl;
    const errs = {};
    for (const fd of askableFields(t)) {
      const err = validateFieldValue(fd, fillValues[fd.token]);
      if (err) errs[fd.token] = err;
    }
    setFillErrors(errs);
    if (Object.keys(errs).length) return;
    const values = Object.fromEntries(
      askableFields(t)
        .filter(fd => fillValues[fd.token] !== undefined && fillValues[fd.token] !== '')
        .map(fd => [fd.token, formatFieldValue(fd, fillValues[fd.token])]));
    const ok = await generateFromTemplate(t, values);
    if (ok) setPendingTpl(null);
  };

  // What was generated last, so changing About / Company below regenerates the
  // same template with the same answers instead of silently leaving a document
  // whose {{tokens}} were resolved against the old pair.
  const lastGen = useRef(null);   // { tpl, values }

  const generateFromTemplate = async (t, fillValuesPayload) => {
    setGenerating(t.id);
    lastGen.current = { tpl: t, values: fillValuesPayload };
    try {
      // The document is born with its subject and company, so the server
      // resolves {{full_name}}, {{job_title}}, {{company_address}}… while
      // generating. Without them the PDF keeps the raw tokens.
      // A candidate is not an employee row, so their details ride along as
      // fill values (same precedence as any typed-in value).
      const emp = subjectId.startsWith('e:') ? subjectId.slice(2) : '';
      const cand = subjectId.startsWith('c:') ? candidates.find(x => x.id === subjectId.slice(2)) : null;
      const values = { ...fillValuesPayload };
      if (cand) Object.assign(values, {
        first_name: cand.firstName || '', last_name: cand.lastName || '',
        full_name: `${cand.firstName || ''} ${cand.lastName || ''}`.trim(),
        email: cand.email || '', job_title: cand.roleTitle || '',
        department: cand.department || '', start_date: cand.expectedStart || '',
      });
      const doc = await api.createDocument({
        // Plumbing, not a document: this exists to render the PDF that goes
        // into the envelope, so it stays out of My Documents.
        title: t.name, templateId: t.id, forSignature: true,
        ...(emp ? { employeeId: emp } : {}),
        ...(entityId ? { entityId } : {}),
        ...(Object.keys(values).length ? { fillValues: values } : {}) });
      // Rendered once with its signature blocks measured, so a template that
      // carries them arrives with every box already on its line.
      const out = await api.documentSigningPdf(doc.id);
      const placed = signingPdfToWizard(out, newRk);
      await pickFile(placed.file, placed.fields.length ? placed : null);
      setDocTemplateId(t.id);
      setTitle(t.name);
      if (!placed.fields.length && (t.signerRoles || []).length) {
        setParties((t.signerRoles || []).map(r => ({
          _rk: newRk(), name: '', email: '', kind: 'internal', party_role: 'signer',
          access_code: '', phone: '', roleLabel: r.label || r.key,
        })));
      }
      toastOk(placed.fields.length
        ? `Generated from "${t.name}" - the signature fields are placed. Add each recipient.`
        : `Generated from "${t.name}" - add recipients and place the fields.`);
      return true;
    } catch (e) {
      toastErr(e?.message || `Could not generate a document from "${t.name}"`);
      return false;
    } finally { setGenerating(''); }
  };

  // Re-generate when the subject or company changes after a template was
  // picked - they are chosen beside the template list, usually AFTER it, and
  // the first document was built without them. Only on the Document step: past
  // it, fields have been placed on the PDF and replacing it would drop them.
  useEffect(() => {
    const gen = lastGen.current;
    if (!gen || !docTemplateId || step !== 0 || generating) return;
    generateFromTemplate(gen.tpl, gen.values);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subjectId, entityId]);

  const [egnyteOpen, setEgnyteOpen] = useState(false);
  const [converting, setConverting] = useState(false);
  const newRk = () => `p${++rkCounter.current}`;
  // `placed` (optional): {fields, parties} from a document whose signature
  // blocks already say where everyone signs - kept instead of cleared.
  async function pickFile(fl, placed = null) {
    if (!fl) return false;
    if (isDocx(fl)) {
      // A Word file is converted on the SERVER, by a real Word layout engine,
      // or not at all. The old client-side path (mammoth -> pdf-lib reflow)
      // rewrote the document to fit US Letter with 56pt margins and the two
      // standard PDF fonts, so an A4 contract in Calibri came out as a Letter
      // page in Helvetica with the characters it could not encode replaced by
      // "?" - and then that was what people signed. Sagar, Sep 16: "0
      // alterations means 0." Refusing beats silently reflowing a contract.
      setConverting(true);
      try {
        fl = await api.convertDocxToPdf(fl);
        toastOk('Word document converted - layout preserved.');
      } catch (e) {
        toastErr(e?.status === 501
          ? 'Word conversion is not available on this deployment yet. Please save the '
            + 'document as PDF in Word (File - Save As - PDF) and upload that, so the '
            + 'signed copy matches your original exactly.'
          : (e?.message || 'Could not convert that Word file - is it a valid .docx?'));
        setConverting(false);
        return false;
      }
      setConverting(false);
    } else if (fl.type !== 'application/pdf') { toastErr('Choose a PDF or Word (.docx) file.'); return false; }
    setFile(fl); setSource('pdf'); setTemplateId(''); setFields(placed?.fields || []);
    setTitle(t => t || fl.name.replace(/\.pdf$/i, ''));
    // No fields came with it: read the PDF's own Signature and Date lines.
    setSuggest(null);
    suggestFor.current = fl;
    if (!placed?.fields?.length) {
      suggestFromPdf(fl).then((blocks) => { if (suggestFor.current === fl && blocks.length) setSuggest({ blocks, used: 0, ids: [] }); });
    }
    if (placed?.parties?.length) { setParties(placed.parties); return true; }
    // Switching INTO pdf mode: fields belong to people via _rk. Parties carried
    // over from a template pick or candidate prefill have no _rk - without one,
    // placeField no-ops and role_key sends as undefined. Backfill it here.
    setParties(ps => ps.length
      ? ps.map(p => p._rk ? p : { party_role: 'signer', access_code: '', phone: '', ...p, _rk: newRk() })
      : [{ _rk: newRk(), name: '', email: '', kind: 'internal', party_role: 'signer', access_code: '', phone: '' }]);
    return true;
  }

  // Documents module handoff (Phase 5): a Document Builder export lands here
  // as a synthetic File on prefill.file - feed it through the exact same
  // pickFile() path a real file-picker selection would take.
  //
  // Then tell the owner to let go of it. A prefill is a ONE-SHOT handoff, and
  // the parent used to hold it until this wizard closed: <ESign> is mounted on
  // the Nexus Sign tab, so leaving the tab and coming back remounted it, saw a
  // prefill still sitting there, reopened the wizard and re-applied
  // prefill.file - silently putting the ORIGINAL export back over whatever the
  // sender had done since, Edit PDF changes included. Releasing it here (after
  // this component's state initializers have already read it) means a remount
  // finds nothing to re-apply.
  //
  // A document that arrives attached was already chosen (Neil, 12/01/2026):
  // the wizard opens on Recipients & Fields, and Document stays one click
  // back. Only once the file is really in - a Word file that would not
  // convert leaves the sender on Document, where the reason is.
  useEffect(() => {
    const arrived = (taken) => Promise.resolve(taken).then((ok) => { if (ok) { setStepDir(1); setStep(1); } });
    if (prefill?.again) {
      // Send Again: the envelope's own file, with the fields and people the
      // state above already read from its payload. Set, not picked - picking
      // clears the fields that were placed on this exact file.
      if (prefill.again.file) { setFile(prefill.again.file); arrived(true); }
    } else if (prefill?.signing) {
      // Documents' Send for Signature: the PDF arrives with its fields placed.
      const placed = signingPdfToWizard(prefill.signing, newRk);
      arrived(pickFile(placed.file, placed.fields.length ? placed : null));
    } else if (prefill?.file) arrived(pickFile(prefill.file));
    if (prefill) onPrefillConsumed?.();
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps

  const setParty = (i, k, v) => setParties(ps => ps.map((p, j) => j === i ? { ...p, [k]: v } : p));
  const movParty = (i, dir) => setParties(ps => {
    const j = i + dir; if (j < 0 || j >= ps.length) return ps;
    const next = [...ps]; [next[i], next[j]] = [next[j], next[i]]; return next;
  });
  const rmParty = (i) => {
    const gone = parties[i];
    setParties(ps => ps.filter((_, j) => j !== i));
    if (isPdf && gone?._rk) setFields(fs => fs.filter(f => f.role !== gone._rk));
    setActiveRecipient(0);
  };
  // Flipping someone to CC drops their placed fields - CC recipients never sign.
  const setPartyRole = (i, role) => {
    const p = parties[i];
    // Approvers and certified-delivery recipients never sign, so any field
    // already placed for them is meaningless - drop it, exactly as for a CC.
    const nonSigning = ['cc', 'approver', 'certified_delivery'].includes(role);
    if (nonSigning && isPdf && p?._rk) setFields(fs => fs.filter(f => f.role !== p._rk));
    setParty(i, 'party_role', role);
    setActiveRecipient(0);
  };
  const pickEmployee = (i, id) => {
    const e = employees.find(x => x.id === id);
    if (e) setParties(ps => ps.map((p, j) => j === i
      ? { ...p, name: `${e.firstName} ${e.lastName}`.trim(), email: e.workEmail, kind: 'internal' } : p));
  };

  // ── Field placement (click OR drag from palette; move + resize on page) ─────
  function placeField(page, x, y, type) {
    const owner = signerParties[activeRecipient]?.p;
    if (!owner?._rk) return;
    const meta = FIELD_META[type] || FIELD_META.sign;
    const id = `f${Date.now()}`;
    setFields(fs => [...fs, {
      id, role: owner._rk, type, page,
      x: Math.min(0.98 - meta.w, Math.max(0, x - meta.w / 2)),
      y: Math.min(0.98 - meta.h, Math.max(0, y - meta.h / 2)),
      w: meta.w, h: meta.h, required: true,
      ...(meta.opts ? { options: ['Option 1', 'Option 2'] } : {}),
    }]);
    if (meta.opts) setOptsFor(id); // choices matter more than position - edit them right away
  }
  // One move per frame - see moveField in the template field editor above.
  const moveComposerField = useCallback((s) => {
    const dx = (s.x - s.startX) / s.rect.width;
    const dy = (s.y - s.startY) / s.rect.height;
    setFields(fs => fs.map(f => {
      if (f.id !== s.fieldId) return f;
      if (s.mode === 'move') {
        return { ...f, x: Math.min(0.99 - f.w, Math.max(0, s.orig.x + dx)), y: Math.min(0.99 - f.h, Math.max(0, s.orig.y + dy)) };
      }
      return { ...f, w: Math.min(0.9, Math.max(0.02, s.orig.w + dx)), h: Math.min(0.4, Math.max(0.012, s.orig.h + dy)) };
    }));
  }, []);
  const onFieldDrag = useCallback((e) => {
    const s = dragState.current; if (!s) return;
    s.x = e.clientX; s.y = e.clientY;
    if (!s.raf) s.raf = requestAnimationFrame(() => { s.raf = 0; if (dragState.current === s) moveComposerField(s); });
  }, [moveComposerField]);
  const endFieldDrag = useCallback(() => {
    const s = dragState.current;
    if (s?.raf) { cancelAnimationFrame(s.raf); s.raf = 0; moveComposerField(s); }
    dragState.current = null; setLiftId(null);
    window.removeEventListener('pointermove', onFieldDrag);
  }, [onFieldDrag, moveComposerField]);
  const startFieldDrag = (e, f, mode) => {
    e.stopPropagation(); e.preventDefault();
    const pageEl = e.currentTarget.closest('[data-espage]');
    if (!pageEl) return;
    dragState.current = { fieldId: f.id, mode, rect: pageEl.getBoundingClientRect(), startX: e.clientX, startY: e.clientY, orig: { ...f } };
    setLiftId(f.id);
    window.addEventListener('pointermove', onFieldDrag);
    window.addEventListener('pointerup', endFieldDrag, { once: true });
  };

  const recipIdx = (role) => Math.max(0, parties.findIndex(p => p._rk === role));
  const editorOverlay = (pageIdx) => (
    <div data-espage {...hand.pageProps(pageIdx, placeField)} style={{ position: 'absolute', inset: 0, ...hand.pageProps(pageIdx, placeField).style }}
      onDragOver={e => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); const t = e.dataTransfer.getData('field'); if (t) { const r = e.currentTarget.getBoundingClientRect(); placeField(pageIdx, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, t); } }}>
      {fields.filter(f => f.page === pageIdx).map(f => {
        const c = rcolor(recipIdx(f.role));
        const M = FIELD_META[f.type];
        return (
          <div key={f.id} onPointerDown={(e) => startFieldDrag(e, f, 'move')} onClick={e => e.stopPropagation()}
            style={{ position: 'absolute', left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%`,
              border: `2px solid ${c.solid}`, background: c.soft, borderRadius: 5, cursor: liftId === f.id ? 'grabbing' : 'grab', touchAction: 'none',
              boxShadow: liftId === f.id ? '0 8px 22px rgba(17,24,39,0.20)' : 'none', zIndex: liftId === f.id ? 2 : undefined, transition: 'box-shadow var(--dur-xs) var(--ease-out)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Inter,sans-serif' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: c.solid, display: 'inline-flex', alignItems: 'center', gap: 4, pointerEvents: 'none', whiteSpace: 'nowrap', overflow: 'hidden' }}>
              <M.Icon size={10} /> {(M.labeled && f.label) || M.label}
            </span>
            {(M.opts || M.labeled) && (
              <button onPointerDown={e => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); (M.labeled ? setLabelFor : setOptsFor)(f.id); }}
                title={M.labeled ? (f.label ? `"${f.label}" - click to edit` : 'Name this attachment')
                  : `Edit choices (${(f.options || []).length})`}
                style={{ position: 'absolute', top: -9, right: 12, width: 18, height: 18, borderRadius: '50%', background: '#fff', color: c.solid, border: `2px solid ${c.solid}`, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}>
                <Pencil size={9} />
              </button>
            )}
            <button onPointerDown={e => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); setFields(fs => fs.filter(x => x.id !== f.id)); }}
              title="Remove" style={{ position: 'absolute', top: -9, right: -9, width: 18, height: 18, borderRadius: '50%', background: c.solid, color: '#fff', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}>
              <X size={11} />
            </button>
            <span onPointerDown={(e) => startFieldDrag(e, f, 'resize')}
              style={{ position: 'absolute', bottom: -6, right: -6, width: 12, height: 12, borderRadius: 3, background: '#fff', border: `2px solid ${c.solid}`, cursor: 'nwse-resize', touchAction: 'none' }} />
          </div>
        );
      })}
      {hand.ghostOn(pageIdx, rcolor(signerParties[activeRecipient]?.i ?? 0).solid)}
    </div>
  );

  const many = isPdf && sendMode === 'many';
  // Suggested Fields: one block of the document's own lines for each signer,
  // in order. A signer added later takes the next block still unplaced; in
  // Send To Many the first block is Each Person's.
  const signerKeys = signerParties.map(x => x.p._rk || '').join('|');
  useEffect(() => {
    if (!suggest || suggest.off || !isPdf) return;
    const keys = signerKeys.split('|').filter(Boolean);
    const upto = Math.min(suggest.blocks.length, keys.length);
    if (suggest.used >= upto) return;
    const made = [];
    for (let i = suggest.used; i < upto; i++) made.push(...fieldsFor(suggest.blocks[i], keys[i]));
    setFields(fs => [...fs, ...made]);
    setSuggest(sg => (sg ? { ...sg, used: upto, ids: [...sg.ids, ...made.map(f => f.id)] } : sg));
  }, [suggest, signerKeys, isPdf]);
  const suggested = suggest && !suggest.off ? fields.filter(f => suggest.ids.includes(f.id)) : [];
  const undoSuggested = () => {
    setFields(fs => fs.filter(f => !suggest.ids.includes(f.id)));
    setSuggest(sg => ({ ...sg, off: true, ids: [] }));
  };
  const moreLines = suggest && !suggest.off && !many ? suggest.blocks.length - suggest.used : 0;
  const suggestNote = suggested.length > 0 && (
    <p data-suggested style={{ fontSize: 13, color: 'var(--ink)', margin: '4px 0 0', lineHeight: 1.5 }}>
      {suggested.length} suggested field{suggested.length === 1 ? '' : 's'} placed from the document's own {linesNamed(suggested)} line{suggested.length === 1 ? '' : 's'}.
      {' '}Move or remove any of them.{' '}
      <button type="button" onClick={undoSuggested}
        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontWeight: 700, color: 'hsl(var(--color-blue))' }}>Undo</button>
      {moreLines > 0 && (
        <span style={{ display: 'block', color: 'var(--muted)', marginTop: 4 }}>
          The document has {moreLines} more signature line{moreLines === 1 ? '' : 's'}. Add a signer and {moreLines === 1 ? 'its' : 'their'} fields are placed too.
        </span>
      )}
    </p>
  );

  // One Envelope <-> Send To Many. Going to many keeps ONE signer, who stands
  // for Each Person and keeps their fields; someone already typed in moves
  // onto the list. Coming back leaves that one signer to be named.
  const setMode = (mode) => {
    if (mode === sendMode) return;
    if (mode === 'many') {
      const first = signerParties[0]?.p || { _rk: newRk(), kind: 'internal', party_role: 'signer' };
      if (first.name?.trim() && /@/.test(first.email || '') && !people.some(q => q.email === first.email.trim().toLowerCase())) {
        setPeople(ps => [...ps, { name: first.name.trim(), email: first.email.trim().toLowerCase(), note: '', kind: first.kind }]);
      }
      setParties([{ ...first, name: '', email: '', access_code: '', phone: '', party_role: 'signer' }]);
      setFields(fs => fs.filter(f => f.role === first._rk));
      setActiveRecipient(0);
    }
    setSendMode(mode);
  };
  const sendLabel = many ? (progress ? `Sending ${progress.at} of ${progress.of}` : `Send ${people.length} Envelope${people.length === 1 ? '' : 's'}`) : 'Send';

  // ── Steps + validation ──────────────────────────────────────────────────────
  // PDF envelopes: recipients and fields live on ONE page (Egnyte Sign style).
  const steps = isPdf ? ['Document', 'Recipients & Fields', 'Review & Send']
                      : ['Document', 'Recipients', 'Preview', 'Review & Send'];
  const partiesOk = () => (many ? people.length > 0 && people.every(personOk)
    : signerParties.length > 0 && parties.every(p => !partyGap(p)));
  // The first recipient still missing something - marked on the form once
  // Next has been pressed, and named in the message (B3, 12/10/2026).
  const firstGap = (() => {
    if (many) return null;
    for (let i = 0; i < parties.length; i++) { const gap = partyGap(parties[i]); if (gap) return { i, gap }; }
    return null;
  })();
  const gapMessage = (g) => {
    const p = parties[g.i]; const first = (p.name || '').trim().split(/\s+/)[0];
    const who = isCC(p) ? `copy ${g.i + 1}` : `signer ${g.i + 1}`;
    if (g.gap === 'name') return `Add a name for ${who}.`;
    if (!String(p.email || '').trim()) return `Add ${first ? `${first}'s` : `${who}'s`} email.`;
    return `${first ? `${first}'s` : `The ${who}'s`} email does not look right.`;
  };
  const gapAt = (i, gap) => (tried && firstGap?.i === i && firstGap.gap === gap ? { 'data-party-gap': '' } : {});
  const badName = (i) => tried && !many && partyGap(parties[i]) === 'name';
  const badEmail = (i) => tried && !many && partyGap(parties[i]) === 'email';
  const stepOk = () => {
    if (step === 0) return source === 'template' ? !!tpl : !!file;
    if (isPdf) return step !== 1 || (partiesOk() && fields.length > 0);
    if (step === 1) return partiesOk();
    return true;
  };
  const stepHint = () => {
    if (step === 0) return 'Pick a template or upload a PDF first.';
    if (many && people.length === 0) return 'Add the people this goes to - type a name or paste a list.';
    if (signerParties.length === 0) return 'At least one recipient has to sign - the rest can receive copies.';
    if (!partiesOk()) return firstGap ? gapMessage(firstGap) : 'Every recipient needs a name and a valid email.';
    if (isPdf && step === 1 && fields.length === 0) return 'Drag at least one field onto the document.';
    return '';
  };
  // One set of nav actions behind two bars - the desktop top bar and the mobile
  // bottom bar below it - so a phone can never end up on a step it cannot leave.
  const goBack = () => { setStepDir(-1); setStep(s => s - 1); };
  const goNext = () => {
    if (!stepOk()) {
      toastErr(stepHint());
      if (step === 1 && firstGap) {
        setTried(true);
        // The box that needs it, scrolled to and focused once it is marked.
        setTimeout(() => {
          const el = document.querySelector('[data-party-gap]');
          el?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
          el?.focus?.({ preventScroll: true });
        }, 0);
      }
      return;
    }
    setStepDir(1); setStep(s => s + 1);
  };
  const sendBlocked = busy || !excludedAck || !documentClass || classBlocked;
  const sendTitle = classBlocked ? 'This document type cannot be signed electronically'
    : !documentClass ? 'Pick the document type to send'
    : excludedAck ? '' : 'Tick the confirmation to send';
  // What is left before Send, said on screen beside it - not only in a
  // tooltip (B5, 12/10/2026).
  const sendWhy = busy ? '' : sendTitle;
  const whyLine = sendWhy && step === steps.length - 1 && (
    <span data-send-why role="status" style={{ fontSize: 13, color: classBlocked ? 'hsl(var(--color-red))' : 'var(--muted)', maxWidth: 220 }}>{sendWhy}</span>
  );
  // Who hears first, by the signing order actually picked.
  const nSigners = signerParties.length;
  const firstName = (signerParties[0]?.p?.name || '').trim();
  const whoHears = many ? 'Everyone is notified right away, each with an envelope of their own. You can remind, void or track them under Sent Requests.'
    : nSigners <= 1 ? `${firstName || 'The signer'} is notified right away. You can remind, void or track it under Sent Requests.`
    : routing === 'parallel' ? 'Everyone is notified right away and can sign in any order. You can remind, void or track it under Sent Requests.'
    : `${firstName || 'Signer 1'} is notified right away; the others follow in order. You can remind, void or track it under Sent Requests.`;

  // Send To Many: the SAME send as one envelope, once a person - each envelope
  // is its own legal record with its own trail, so each goes through the one
  // route that checks it. A person who could not be sent stays on the list
  // with the reason; the rest are gone from it, so Try Again never doubles up.
  async function sendToMany() {
    if (busy) return; setBusy(true);
    const each = signerParties[0]?.p;
    const left = []; let first = null, ok = 0;
    for (let i = 0; i < people.length; i++) {
      const person = people[i];
      setProgress({ at: i + 1, of: people.length });
      try {
        const form = new FormData();
        form.append('file', file);
        form.append('payload', JSON.stringify({
          title: titleFor(title.trim() || file.name, person), entityId, message, expiresOn, fields, routing: 'sequential', excludedAck,
          documentClass, governingLaw,
          parties: [{ roleKey: each._rk, name: person.name, email: person.email, kind: person.kind || kindOf(person.email, employees), ordinal: 1, partyRole: 'signer', accessCode: '', phone: '' }],
        }));
        const sent = await api.sendSignPdf(form);
        first = first || sent; ok++;
      } catch (e) {
        left.push({ ...person, error: e?.message || 'Could not send.' });
        // The very first one failing is about the envelope, not the person:
        // stop there, with everyone still on the list.
        if (!ok && i === 0) { left.push(...people.slice(1)); break; }
      }
    }
    setProgress(null);
    if (ok) onSent(first, { many: ok });
    if (left.length) {
      setPeople(left); setBusy(false);
      toastErr(ok ? `${ok} sent, ${left.filter(p => p.error).length} not sent - they are still on the list with the reason.` : (left[0].error || 'Could not send.'));
      return;
    }
    toastOk(`Sent ${ok} envelope${ok === 1 ? '' : 's'}, one to each person.`);
    onClose();
  }

  // One envelope: for the Send button (ui/LoadingButton) - what it gets back
  // runs once its check has been seen. Send To Many keeps its own button,
  // which counts the envelopes as they go.
  async function send() {
    if (many) return sendToMany();
    if (busy) return false; setBusy(true);
    const subject = subjectId.startsWith('e:') ? { employee_id: subjectId.slice(2) }
      : subjectId.startsWith('c:') ? { candidate_id: subjectId.slice(2) } : {};
    try {
      let sent;
      if (source === 'template') {
        sent = await api.sendSignRequest({
          template_id: tpl.id, title: title.trim(), ...subject, entity_id: entityId,
          message, expires_on: expiresOn, routing,
          merge: Object.fromEntries(Object.entries(merge).filter(([, v]) => String(v).trim())),
          excluded_ack: excludedAck, document_class: documentClass, governing_law: governingLaw,
          parties: withRoles.map(p => ({ role_key: p.role_key, name: p.name, email: p.email, kind: p.kind, ordinal: p.ordinal, party_role: p.party_role || 'signer', access_code: p.access_code || '', org: p.org || '', title: p.title || '', phone: p.phone || '', code_sms: !!p.code_sms })),
        });
      } else {
        const form = new FormData();
        form.append('file', file);
        form.append('payload', JSON.stringify({
          title: title.trim() || file.name,
          ...(subject.employee_id ? { employeeId: subject.employee_id } : {}),
          ...(subject.candidate_id ? { candidateId: subject.candidate_id } : {}),
          entityId, message, expiresOn, fields, routing, excludedAck,
          documentClass, governingLaw,
          parties: withRoles.map(p => ({ roleKey: p.role_key, name: p.name, email: p.email, kind: p.kind, ordinal: p.ordinal, partyRole: p.party_role || 'signer', accessCode: p.access_code || '', org: p.org || '', title: p.title || '', phone: p.phone || '' })),
        }));
        sent = await api.sendSignPdf(form);
      }
      const nSign = (sent.parties || []).filter(p => p.partyRole !== 'cc').length;
      const nCC = (sent.parties || []).length - nSign;
      toastOk(`Sent "${sent.title}" to ${nSign} signer${nSign === 1 ? '' : 's'}${nCC ? ` + ${nCC} CC` : ''}.`);
      return () => { onSent(sent); onClose(); };
    } catch (e) { toastErr(e?.message || 'Could not send.'); setBusy(false); throw e; }
  }

  const previewPara = (para, pi) => {
    const resolved = String(para).replace(MERGE_RE, (m0, k) => previewMerge[k] || m0);
    const parts = []; let last = 0, m;
    const re = new RegExp(FIELD_RE.source, 'g');
    while ((m = re.exec(resolved)) !== null) {
      if (m.index > last) parts.push(<span key={`t${last}`}>{resolved.slice(last, m.index)}</span>);
      const [, type, role, label = ''] = m;
      const ri = (tpl?.roles || []).findIndex(r => r.key === role);
      const c = rcolor(Math.max(0, ri));
      const M = FIELD_META[type] || FIELD_META.sign;
      parts.push(
        <span key={`f${m.index}`} style={{ display: type === 'sign' ? 'inline-block' : 'inline', margin: type === 'sign' ? '6px 0' : 0 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: type === 'sign' ? '7px 16px' : '2px 9px', borderRadius: 7, border: `1.5px solid ${c.solid}`, background: c.soft, color: c.solid, fontSize: type === 'sign' ? 12 : 11, fontWeight: 700, fontFamily: 'Inter,sans-serif' }}>
            <M.Icon size={type === 'sign' ? 13 : 10} /> {M.label}{label ? ` · ${label}` : ''} - {withRoles.find(p => p.role_key === role)?.name || (tpl?.roles || []).find(r => r.key === role)?.label || role}
          </span>
        </span>);
      last = m.index + m[0].length;
    }
    if (last < resolved.length) parts.push(<span key="end">{resolved.slice(last)}</span>);
    const unresolvedHere = [...resolved.matchAll(MERGE_RE)].length > 0;
    return <div key={pi} style={{ margin: '0 0 12px', fontSize: 14, lineHeight: 1.7, whiteSpace: 'pre-wrap', background: unresolvedHere ? 'rgba(251,191,36,0.09)' : 'transparent', borderRadius: 6 }}>{parts}</div>;
  };
  const unresolvedTokens = useMemo(() => {
    if (!tpl) return [];
    const un = new Set();
    for (const para of tpl.body || [])
      for (const m of String(para).replace(MERGE_RE, (m0, k) => previewMerge[k] || m0).matchAll(MERGE_RE)) un.add(m[1]);
    return [...un];
  }, [tpl, previewMerge]);

  return (
    <div ref={boxRef} style={fillPanelStyle(boxH)}>
      {/* Top bar: title + step pills + nav. Desktop only - on a phone the pills
          wrap into a stack that ate half the screen before the form even
          started, so mobile gets the slim bottom bar at the end of this panel
          instead and the envelope title moves into step 0. */}
      {!isMobile && (
      <div style={{ padding: '10px 18px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 12, background: 'var(--card)', flexShrink: 0, flexWrap: 'wrap' }}>
        <button onClick={requestClose} title="Close" aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 6 }}><X size={19} /></button>
        <input className="form-input" value={title} onChange={e => setTitle(e.target.value)} placeholder="Envelope title…"
          style={{ fontWeight: 700, fontSize: 14, width: 'min(300px, 26vw)' }} />
        <div style={{ flex: 1, display: 'flex', gap: 4, justifyContent: 'center', flexWrap: 'wrap' }}>
          {steps.map((s, i) => (
            <button key={s} onClick={() => { if (i < step) { setStepDir(-1); setStep(i); } }}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '6px 13px', borderRadius: 20, fontSize: 12, fontWeight: 700, fontFamily: 'Inter,sans-serif', border: 'none', cursor: i < step ? 'pointer' : 'default',
                background: i === step ? 'var(--pine)' : i < step ? 'hsla(var(--color-green),0.12)' : 'var(--mist)',
                color: i === step ? '#fff' : i < step ? 'hsl(var(--color-green))' : 'var(--muted)' }}>
              <span style={{ width: 17, height: 17, borderRadius: '50%', background: i === step ? 'rgba(255,255,255,0.25)' : 'transparent', border: i === step ? 'none' : '1.5px solid currentColor', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11 }}>
                {i < step ? <CheckCircle size={11} /> : i + 1}
              </span>
              {s}
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {roomyBar && whyLine}
          {draftBtn}
          {step > 0 && <button className="secondary-btn" onClick={goBack} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13 }}><ChevronLeft size={13} /> Back</button>}
          {step < steps.length - 1 ? (
            <button className="primary-btn" onClick={goNext}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, opacity: stepOk() ? 1 : 0.55 }}>
              Next <ChevronRight size={13} />
            </button>
          ) : many ? (
            <button className="primary-btn" onClick={send} disabled={sendBlocked} title={sendTitle}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, opacity: sendBlocked ? 0.6 : 1 }}>
              {busy ? <Spinner size={14} /> : <Send size={13} />} {sendLabel}
            </button>
          ) : (
            <LoadingButton onClick={send} disabled={sendBlocked} title={sendTitle} icon={<Send size={13} />} busyLabel="Sending…" doneLabel="Sent"
              style={{ fontSize: 13, opacity: sendBlocked ? 0.6 : 1 }}>{sendLabel}</LoadingButton>
          )}
        </div>
      </div>
      )}

      <div ref={stepRef} style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
        {/* STEP 0 - Document */}
        {step === 0 && (
          <div style={{ maxWidth: 980, margin: '0 auto', padding: isMobile ? '14px 12px' : '26px 18px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 18 }}>
              <div>
                {/* The company's ONE template library (requirement 25 - Nexus
                    Sign signs, it does not manage templates). Most-used first,
                    because with 15-60 templates the handful people actually
                    send should be at the top rather than whatever sorts first
                    alphabetically. */}
                {pendingTpl ? (
                  /* The template's own variables, asked for right here. Same
                     TypedFieldInput and validateFieldValue the Documents
                     wizard uses - one form, two doors. */
                  <>
                    <label style={FL}>Fill In {pendingTpl.name}</label>
                    <div style={{ border: '1.5px solid var(--line)', borderRadius: 12, padding: 14, background: 'var(--card)' }}>
                      {/* Blank is a real answer: anything left empty is filled
                          from the person picked in About (and the Company)
                          when the document is generated. */}
                      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 10px' }}>
                        Leave a field blank to fill it from the person in <strong>About</strong> and the selected <strong>Company</strong>.
                      </p>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 11, ...(isMobile ? {} : { maxHeight: 420, overflowY: 'auto' }) }}>
                        {askableFields(pendingTpl).map(fd => (
                          <div key={fd.token}>
                            <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)', display: 'block', marginBottom: 4 }}>
                              {fd.label}{fd.required && <span style={{ color: 'hsl(var(--color-red))' }}> *</span>}
                            </label>
                            {fd.description && (
                              <p style={{ fontSize: 11, color: 'var(--muted)', margin: '0 0 4px' }}>{fd.description}</p>
                            )}
                            <TypedFieldInput def={fd} value={fillValues[fd.token]} error={fillErrors[fd.token]}
                              onChange={(v) => setFillValues(prev => ({ ...prev, [fd.token]: v }))} />
                            {fillErrors[fd.token] && (
                              <p style={{ fontSize: 11, color: 'hsl(var(--color-red))', margin: '3px 0 0' }}>{fillErrors[fd.token]}</p>
                            )}
                          </div>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
                        <button className="secondary-btn" style={{ fontSize: 13 }}
                          onClick={() => { setPendingTpl(null); setFillErrors({}); }}>Back to templates</button>
                        <button className="primary-btn" disabled={!!generating} onClick={submitTemplateFill}
                          style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {generating ? <Spinner size={13} /> : <ArrowRight size={13} />}
                          Generate &amp; Continue
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                <>
                <label style={FL}>Start From a Template</label>
                <div style={{ position: 'relative', marginBottom: 8 }}>
                  <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
                  <input className="form-input" value={tplQuery} onChange={e => setTplQuery(e.target.value)}
                    placeholder="Search templates…" style={{ width: '100%', fontSize: 13, paddingLeft: 30 }} />
                </div>
                {/* On a phone this list used to be a 340px scroller that filled the
                    whole panel, so a drag scrolled the templates and never reached
                    the upload box or About/Company below it. One scroll surface
                    there: the panel's own. */}
                <div style={{ display: 'grid', borderTop: '1px solid var(--line)', ...(isMobile ? {} : { maxHeight: 340, overflowY: 'auto' }) }}>
                  {shownDocTemplates.map(t => (
                    <button key={t.id} onClick={() => pickDocTemplate(t)} disabled={generating === t.id} aria-pressed={docTemplateId === t.id} data-template-row
                      style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 6px', cursor: 'pointer', textAlign: 'left', fontFamily: 'Inter,sans-serif',
                        background: 'none', border: 'none', borderBottom: '1px solid var(--line)', borderRadius: 0 }}>
                      <FileText size={17} style={{ color: 'var(--pine)', flexShrink: 0 }} />
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{t.name}</span>
                        <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                          {t.department || 'Company-wide'}
                          {t.usageCount > 0 && ` · used ${t.usageCount} time${t.usageCount === 1 ? '' : 's'}`}
                          {(t.signerRoles || []).length > 0 && ` · ${t.signerRoles.length} signer${t.signerRoles.length === 1 ? '' : 's'}`}
                        </span>
                      </span>
                      {generating === t.id
                        ? <Spinner size={16} />
                        : docTemplateId === t.id && <CheckCircle size={17} style={{ color: 'var(--pine)' }} />}
                    </button>
                  ))}
                  {docTemplates === null && (
                    <LoadingState compact label="Loading templates…" />
                  )}
                  {docTemplates !== null && shownDocTemplates.length === 0 && (
                    <div style={{ fontSize: 13, color: 'var(--muted)', padding: '14px 16px', border: '1.5px dashed var(--line)', borderRadius: 12 }}>
                      {tplQuery.trim()
                        ? `No active template matches "${tplQuery.trim()}".`
                        : 'No active templates yet - create one in the Templates tab, or upload a PDF →'}
                    </div>
                  )}
                </div>
                </>
                )}
              </div>
              <div>
                <label style={FL}>Or Choose a PDF or Word Document</label>
                <label onDragOver={e => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)}
                  onDrop={e => { e.preventDefault(); setDragOver(false); pickFile(e.dataTransfer.files?.[0]); }}
                  style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, minHeight: 180, borderRadius: 14, cursor: 'pointer',
                    border: `2px dashed ${dragOver || (isPdf && file) ? 'var(--pine)' : 'var(--line)'}`, background: dragOver ? 'hsla(var(--color-green),0.06)' : 'var(--card)', padding: 20 }}>
                  <UploadCloud size={30} style={{ color: isPdf && file ? 'var(--pine)' : 'var(--muted)' }} />
                  {isPdf && file ? (
                    <>
                      <span style={{ fontSize: 13, fontWeight: 700 }}>{file.name}</span>
                      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{fileSize(file.size)} · click to replace</span>
                    </>
                  ) : (
                    <>
                      <span style={{ fontSize: 13, fontWeight: 700 }}>Drop a PDF or Word file here</span>
                      <span style={{ fontSize: 12, color: 'var(--muted)' }}>or click to browse your computer</span>
                    </>
                  )}
                  <input type="file" accept="application/pdf,.docx" style={{ display: 'none' }} onChange={e => pickFile(e.target.files?.[0])} />
                </label>
                {/* Two sources, side by side: this computer, or the company
                    file store. Most documents that get signed already live in
                    Egnyte, and making people download-then-re-upload is the
                    same round trip the filing rule exists to remove. */}
                <button className="secondary-btn" onClick={() => setEgnyteOpen(true)} disabled={converting}
                  title="Pick a document from the company Egnyte file store"
                  style={{ marginTop: 10, width: '100%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7, fontSize: 13 }}>
                  <Cloud size={14} /> Choose from Egnyte
                </button>
                {converting && (
                  <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }}>
                    <Spinner size={13} />
                    Converting the Word document, preserving its layout…
                  </div>
                )}
                {isPdf && file && (
                  <button className="secondary-btn" onClick={() => setPdfEditOpen(true)}
                    title="Fix the PDF itself - text, pages, images - before placing fields"
                    style={{ marginTop: 10, width: '100%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, fontSize: 13 }}>
                    <Pencil size={13} /> Edit PDF
                  </button>
                )}

                <div style={{ marginTop: 18, display: 'grid', gap: 12 }}>
                  <div>
                    <label style={FL}>About (Person - Fills Merge Fields)</label>
                    <PersonSelect value={subjectRows.find(r => r.key === subjectId)?.email || null}
                      onChange={v => setSubjectId(subjectRows.find(r => r.email === v)?.key || '')}
                      people={subjectRows} placeholder="Pick a person" noneLabel="None" ariaLabel="About"
                      style={{ height: 38, padding: '0 13px', borderRadius: 10, fontSize: 13, fontWeight: 400 }} />
                  </div>
                  <div>
                    <label style={FL}>Company</label>
                    <select className="form-input" style={{ width: '100%' }} value={entityId} onChange={e => setEntityId(e.target.value)}>
                      {entities.map(en => <option key={en.id} value={en.id}>{en.name}</option>)}
                    </select>
                  </div>
                  {/* Phones have no top bar to hold the title input, so it lives
                      here - below the template/PDF pick that fills it in. */}
                  {isMobile && (
                    <div>
                      <label style={FL}>Envelope Title</label>
                      <input className="form-input" style={{ width: '100%', fontWeight: 700 }} value={title}
                        onChange={e => setTitle(e.target.value)} placeholder="Envelope title…" />
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* STEP 1 - Recipients (template envelopes; PDF mode edits them beside the fields) */}
        {step === 1 && !isPdf && (
          <div style={{ maxWidth: 760, margin: '0 auto', padding: '26px 18px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
              <Users size={16} style={{ color: 'var(--pine)' }} />
              <span style={{ fontSize: 14, fontWeight: 800 }}>Who signs?</span>
              <div style={{ flex: 1 }} />
              {signerParties.length > 1 && (
                <div style={{ display: 'inline-flex', borderRadius: 8, border: '1px solid var(--line)', overflow: 'hidden' }}
                  title="In order: one signer at a time, in the numbered order. All at once: everyone is invited immediately.">
                  {[['sequential', 'Sign in order'], ['parallel', 'All at once']].map(([v, l]) => (
                    <button key={v} onClick={() => setRouting(v)}
                      style={{ padding: '5px 14px', fontSize: 12, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif', background: routing === v ? 'var(--pine)' : 'var(--card)', color: routing === v ? '#fff' : 'var(--muted)' }}>{l}</button>
                  ))}
                </div>
              )}
            </div>
            {parties.map((p, i) => {
              const c = rcolor(i);
              const cc = isCC(p);
              return (
                <div key={i} style={{ display: 'flex', gap: 12, marginBottom: 10, alignItems: 'stretch' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, paddingTop: 10 }}>
                    <button onClick={() => movParty(i, -1)} disabled={i === 0} style={{ background: 'none', border: 'none', cursor: i === 0 ? 'default' : 'pointer', color: i === 0 ? 'var(--line)' : 'var(--muted)', display: 'flex', padding: 2 }}><ChevronUp size={14} /></button>
                    <span style={{ width: 26, height: 26, borderRadius: '50%', background: cc ? 'var(--mist)' : c.solid, color: cc ? 'var(--muted)' : '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: cc ? 11 : 13, fontWeight: 800 }}>{cc ? 'CC' : i + 1}</span>
                    <button onClick={() => movParty(i, 1)} disabled={i === parties.length - 1} style={{ background: 'none', border: 'none', cursor: i === parties.length - 1 ? 'default' : 'pointer', color: i === parties.length - 1 ? 'var(--line)' : 'var(--muted)', display: 'flex', padding: 2 }}><ChevronDown size={14} /></button>
                  </div>
                  <div style={{ flex: 1, padding: '10px 0 14px', borderBottom: '1px solid var(--line)' }}>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                      {p.roleLabel && <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{p.roleLabel}</span>}
                      {/* Template roles are the document's signature slots - they must sign.
                          Free (pdf/CC) parties can flip between signing and copy-only. */}
                      {(isPdf || cc) && (
                        <div style={{ display: 'inline-flex', borderRadius: 8, border: '1px solid var(--line)', overflow: 'hidden' }}>
                          {[['signer', 'Needs to sign'], ['approver', 'Approves'],
                            ['certified_delivery', 'Confirms receipt'],
                            ['cc', 'Receives a copy']].map(([v, l]) => (
                            <button key={v} onClick={() => setPartyRole(i, v)} disabled={!isPdf && v === 'signer'}
                              title={v === 'approver' ? 'Approves without signing - the envelope waits for them'
                                : v === 'certified_delivery' ? 'Must confirm receipt - never signs'
                                : v === 'cc' ? 'Receives the completed copy, never acts' : 'Signs the document'}
                              style={{ padding: '4px 11px', fontSize: 11, fontWeight: 700, border: 'none', cursor: (!isPdf && v === 'signer') ? 'default' : 'pointer', fontFamily: 'Inter,sans-serif', background: (p.party_role || 'signer') === v ? 'var(--pine)' : 'var(--card)', color: (p.party_role || 'signer') === v ? '#fff' : 'var(--muted)', opacity: (!isPdf && v === 'signer') ? 0.45 : 1 }}>{l}</button>
                          ))}
                        </div>
                      )}
                      <div style={{ flex: 1 }} />
                      <div style={{ display: 'inline-flex', borderRadius: 8, border: '1px solid var(--line)', overflow: 'hidden' }}>
                        {[['internal', 'Teammate'], ['external', 'External']].map(([v, l]) => (
                          <button key={v} onClick={() => setParties(ps => ps.map((q, j) => j === i
                            ? { ...q, kind: v, ...(v === 'internal' ? { access_code: '' } : {}) } : q))}
                            style={{ padding: '4px 12px', fontSize: 11, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif', background: p.kind === v ? 'var(--pine)' : 'var(--card)', color: p.kind === v ? '#fff' : 'var(--muted)' }}>{l}</button>
                        ))}
                      </div>
                      {((!tpl && parties.length > 1) || (tpl && cc)) && (
                        <button onClick={() => rmParty(i)} title="Remove" style={{ background: 'none', border: 'none', color: 'hsl(var(--color-red))', cursor: 'pointer', display: 'flex', padding: 3 }}><Trash2 size={14} /></button>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                      <NameCombo value={p.name} employees={employees} invalid={badName(i)}
                        inputProps={gapAt(i, 'name')}
                        onChange={v => setParty(i, 'name', v)} onPick={emp => pickEmployee(i, emp.id)} />
                      <input className="form-input" placeholder="email@…" value={p.email} onChange={e => setParty(i, 'email', e.target.value)}
                        aria-invalid={badEmail(i) || undefined} {...gapAt(i, 'email')} style={badEmail(i) ? INVALID : undefined} />
                    </div>
                    {!cc && (
                      /* Capacity to bind - printed on the Certificate of
                         Completion next to the signature. Optional: an employee
                         signing for themselves needs neither. */
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 8 }}>
                        <input className="form-input" style={{ fontSize: 12 }} placeholder="Title (optional)"
                          value={p.title || ''} onChange={e => setParty(i, 'title', e.target.value)} />
                        <input className="form-input" style={{ fontSize: 12 }} placeholder="Company (optional)"
                          value={p.org || ''} onChange={e => setParty(i, 'org', e.target.value)} />
                      </div>
                    )}
                    {!cc && (
                      /* Every signature needs a one-time code. It goes to their
                         email by default; a number here lets them choose a text
                         instead, which is a genuinely separate channel from the
                         one the signing link arrived on. Nexus never looks a
                         number up - a guessed one would text a signing
                         credential to a stranger. */
                      <>
                        {/* The one self-formatting box (Neil, 12/29/2026): what is
                            typed always carries its country code - a teammate's
                            own country when the digits come without one. */}
                        <PhoneBox fieldStyle={{ marginTop: 8, width: '100%', fontSize: 12 }} autoComplete="off"
                          placeholder="Mobile with country code (optional) - e.g. +1 949 400 3330 - lets them get their code by text"
                          value={p.phone || ''} maxLength={40} defaultCountry={partyCountry(p, employees)}
                          onChange={v => setParty(i, 'phone', v)} />
                        <PhoneHint phone={p.phone} />
                      </>
                    )}
                    {p.kind === 'external' && !cc && (
                      <AccessCodeField value={p.access_code || ''} phone={p.phone || ''}
                        codeSms={!!p.code_sms}
                        onChange={(v) => setParty(i, 'access_code', v)}
                        onCodeSmsChange={(v) => setParty(i, 'code_sms', v)} />
                    )}
                  </div>
                </div>
              );
            })}
            <div style={{ display: 'flex', gap: 8, marginLeft: 38, flexWrap: 'wrap' }}>
              {!tpl && (
                <button className="secondary-btn" onClick={() => setParties(ps => [...ps, { _rk: newRk(), name: '', email: '', kind: 'internal', party_role: 'signer', access_code: '', phone: '' }])}
                  style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Plus size={13} /> Add Signer</button>
              )}
              <button className="secondary-btn" onClick={() => setParties(ps => [...ps, { _rk: newRk(), name: '', email: '', kind: 'internal', party_role: 'cc', access_code: '', phone: '' }])}
                style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Plus size={13} /> Add CC (copy only)</button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 14, marginLeft: 38 }}>
              Teammates get a bell notification and sign inside Nexus. External recipients get a secure email link - no login needed.
              CC recipients don't sign; they receive the sealed copy when everyone else has.
            </p>
          </div>
        )}

        {/* STEP 1 (pdf) - Recipients & fields on ONE page, Egnyte-Sign style */}
        {step === 1 && isPdf && (
          <div style={{ display: 'flex', height: '100%', minHeight: 0, alignItems: 'stretch' }}>
            {/* The page tools are a row of their own above the scrolling
                pages - they used to stick to the top of the scroll with
                nothing behind them and sat on the document's words (B2,
                12/10/2026). */}
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
              <div data-page-tools style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6, padding: '8px 20px', borderBottom: '1px solid var(--line)', background: 'var(--card)', flexShrink: 0 }}>
                {pageInView.pages > 0 && (
                  <span aria-live="polite" style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600, marginRight: 8, fontVariantNumeric: 'tabular-nums' }}>
                    Page {pageInView.page} of {pageInView.pages}
                  </span>
                )}
                <button className="secondary-btn" onClick={() => setPdfEditOpen(true)} title="Edit the PDF itself (placed fields reset afterwards)"
                  style={{ padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}><Pencil size={12} /> Edit PDF</button>
                <button className="secondary-btn" onClick={() => setZoom(z => Math.max(0.6, +(z - 0.15).toFixed(2)))} style={{ padding: '5px 9px' }}><ZoomOut size={13} /></button>
                <span style={{ alignSelf: 'center', fontSize: 12, fontWeight: 700, color: 'var(--muted)', width: 42, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
                <button className="secondary-btn" onClick={() => setZoom(z => Math.min(1.6, +(z + 0.15).toFixed(2)))} style={{ padding: '5px 9px' }}><ZoomIn size={13} /></button>
              </div>
              <div style={{ flex: 1, overflowY: 'auto', padding: '24px 20px 30px', minHeight: 0 }}>
                <PdfDoc file={file} zoom={zoom} renderOverlay={editorOverlay} labels={false}
                  onPageInView={(i, n) => setPageInView(v => (v.page === i + 1 && v.pages === n ? v : { page: i + 1, pages: n }))} />
              </div>
            </div>
            <FieldsPanel width={368} note={suggestNote}
              recipients={many ? [{ label: 'Each Person', sub: '', color: rcolor(signerParties[0]?.i || 0) }]
                : signerParties.map(({ p, i }) => ({ label: p.name || `Recipient ${i + 1}`, sub: p.email || '', color: rcolor(i) }))}
              activeIdx={many ? 0 : activeRecipient} onPick={many ? () => {} : setActiveRecipient}
              activeType={hand.inHand} setActiveType={hand.pick} placed={fields.length}
              recipientsSlot={(
                <div style={{ marginBottom: 4 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', flex: 1 }}>Who Signs</span>
                    {/* One document to a list of people, one envelope each
                        (12/01/2026) - a switch here, not a second wizard. */}
                    {!tpl && (
                      <div role="group" aria-label="How this is sent" style={{ display: 'inline-flex', borderRadius: 7, border: '1px solid var(--line)', overflow: 'hidden' }}>
                        {[['one', 'One Envelope'], ['many', 'Send To Many']].map(([v, l]) => (
                          <button key={v} type="button" aria-pressed={sendMode === v} onClick={() => setMode(v)}
                            title={v === 'many' ? 'The same document and fields to a list of people - a separate envelope each' : 'One envelope, one or more signers'}
                            style={{ padding: '3px 9px', fontSize: 11, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif', background: sendMode === v ? 'var(--ink)' : 'var(--card)', color: sendMode === v ? 'var(--card)' : 'var(--muted)' }}>{l}</button>
                        ))}
                      </div>
                    )}
                  </div>
                  {many && <SendManyPanel people={people} onChange={setPeople} employees={employees} NameBox={NameCombo} toastOk={toastOk} toastErr={toastErr} />}
                  {!many && (<>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: signerParties.length > 1 ? 8 : 0 }}>
                    {signerParties.length > 1 && (
                      <div style={{ display: 'inline-flex', borderRadius: 7, border: '1px solid var(--line)', overflow: 'hidden' }}
                        title="In order: one at a time. All at once: everyone is invited immediately.">
                        {[['sequential', 'In order'], ['parallel', 'All at once']].map(([v, l]) => (
                          <button key={v} onClick={() => setRouting(v)}
                            style={{ padding: '3px 9px', fontSize: 11, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif', background: routing === v ? 'var(--pine)' : 'var(--card)', color: routing === v ? '#fff' : 'var(--muted)' }}>{l}</button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'grid' }}>
                    {parties.map((p, i) => {
                      const c = rcolor(i), cc = isCC(p);
                      return (
                        <div key={i} data-signer-row style={{ padding: i === 0 ? '0 0 12px' : '12px 0', borderTop: i === 0 ? 'none' : '1px solid var(--line)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 6, flexWrap: 'wrap' }}>
                            <span style={{ width: 20, height: 20, borderRadius: '50%', background: cc ? 'var(--mist)' : c.solid, color: cc ? 'var(--muted)' : '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, flexShrink: 0 }}>{cc ? 'CC' : i + 1}</span>
                            <div style={{ display: 'inline-flex', borderRadius: 7, border: '1px solid var(--line)', overflow: 'hidden' }}>
                              {[['signer', 'Signs'], ['approver', 'Approves'],
                                ['certified_delivery', 'Receipt'], ['cc', 'Copy']].map(([v, l]) => (
                                <button key={v} onClick={() => setPartyRole(i, v)}
                                  style={{ padding: '2px 8px', fontSize: 11, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif', background: (p.party_role || 'signer') === v ? 'var(--pine)' : 'var(--card)', color: (p.party_role || 'signer') === v ? '#fff' : 'var(--muted)' }}>{l}</button>
                              ))}
                            </div>
                            <div style={{ display: 'inline-flex', borderRadius: 7, border: '1px solid var(--line)', overflow: 'hidden' }}>
                              {[['internal', 'Teammate'], ['external', 'External']].map(([v, l]) => (
                                <button key={v} onClick={() => setParties(ps => ps.map((q, j) => j === i ? { ...q, kind: v, ...(v === 'internal' ? { access_code: '' } : {}) } : q))}
                                  style={{ padding: '2px 8px', fontSize: 11, fontWeight: 700, border: 'none', cursor: 'pointer', fontFamily: 'Inter,sans-serif', background: p.kind === v ? 'var(--pine)' : 'var(--card)', color: p.kind === v ? '#fff' : 'var(--muted)' }}>{l}</button>
                              ))}
                            </div>
                            <div style={{ flex: 1 }} />
                            {parties.length > 1 && (
                              <button onClick={() => rmParty(i)} title="Remove"
                                style={{ background: 'none', border: 'none', color: 'hsl(var(--color-red))', cursor: 'pointer', display: 'flex', padding: 2 }}><Trash2 size={12} /></button>
                            )}
                          </div>
                          <NameCombo value={p.name} employees={employees} invalid={badName(i)}
                            inputProps={gapAt(i, 'name')}
                            onChange={v => setParty(i, 'name', v)} onPick={emp => pickEmployee(i, emp.id)}
                            placeholder="Full name - type to search" />
                          <input className="form-input" placeholder="email@…" value={p.email}
                            aria-invalid={badEmail(i) || undefined} {...gapAt(i, 'email')}
                            onChange={e => setParty(i, 'email', e.target.value)} style={{ width: '100%', marginTop: 6, fontSize: 12, ...(badEmail(i) ? INVALID : null) }} />
                          {!cc && (
                            <>
                              <PhoneBox fieldStyle={{ marginTop: 6, width: '100%', fontSize: 12 }} autoComplete="off"
                                placeholder="Mobile with country code (optional) - e.g. +91 98765 43210"
                                value={p.phone || ''} maxLength={40} defaultCountry={partyCountry(p, employees)}
                                onChange={v => setParty(i, 'phone', v)} />
                              <PhoneHint phone={p.phone} />
                            </>
                          )}
                          {p.kind === 'external' && !cc && (
                            <AccessCodeField compact value={p.access_code || ''} phone={p.phone || ''}
                              codeSms={!!p.code_sms}
                              onChange={(v) => setParty(i, 'access_code', v)}
                              onCodeSmsChange={(v) => setParty(i, 'code_sms', v)} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                    <button className="secondary-btn" onClick={() => setParties(ps => [...ps, { _rk: newRk(), name: '', email: '', kind: 'internal', party_role: 'signer', access_code: '', phone: '' }])}
                      style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={11} /> Signer</button>
                    <button className="secondary-btn" onClick={() => setParties(ps => [...ps, { _rk: newRk(), name: '', email: '', kind: 'internal', party_role: 'cc', access_code: '', phone: '' }])}
                      style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={11} /> CC (copy only)</button>
                  </div>
                  </>)}
                  <div style={{ height: 1, background: 'var(--line)', margin: '14px 0 10px' }} />
                </div>
              )} />
          </div>
        )}
        {/* STEP 2 - Live preview (template) */}
        {step === 2 && !isPdf && tpl && (
          <div style={{ maxWidth: 1100, margin: '0 auto', padding: '26px 18px', display: 'grid', gridTemplateColumns: mergeTokens.length ? 'minmax(220px, 300px) 1fr' : '1fr', gap: 20, alignItems: 'start' }}>
            {mergeTokens.length > 0 && (
              <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 14, padding: '16px 16px', position: 'sticky', top: 20 }}>
                <label style={FL}>Merge Fields</label>
                <p style={{ fontSize: 11, color: 'var(--muted)', margin: '0 0 12px' }}>Blank = auto-filled from the person/company. Highlighted paragraphs still have gaps.</p>
                <div style={{ display: 'grid', gap: 10 }}>
                  {mergeTokens.map(tk => (
                    <div key={tk}>
                      <label style={{ ...FL, marginBottom: 3, fontSize: 11, textTransform: 'capitalize' }}>{tk.replace(/_/g, ' ')}{unresolvedTokens.includes(tk) && <span style={{ color: 'var(--dk-amber-ink, #b45309)' }}> · needed</span>}</label>
                      <input className="form-input" style={{ width: '100%', borderColor: unresolvedTokens.includes(tk) ? '#fbbf24' : undefined }}
                        value={merge[tk] || ''} placeholder={previewMerge[tk] || 'type a value'}
                        onChange={e => setMerge(m => ({ ...m, [tk]: e.target.value }))} />
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div style={{ background: '#fff', border: '1px solid var(--line)', borderRadius: 4, padding: '34px 42px', color: '#111827', boxShadow: '0 2px 12px rgba(0,0,0,0.1)' }}>
              {(tpl.body || []).map(previewPara)}
              {(tpl.attachments || []).length > 0 && (
                <div style={{ marginTop: 20, paddingTop: 14, borderTop: '1px dashed #e5e7eb' }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: '#111827', marginBottom: 8 }}>Also in This Packet</div>
                  {tpl.attachments.map((a, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '5px 0', color: '#374151' }}>
                      <FileText size={13} style={{ color: 'var(--pine)' }} />
                      {a.name} <span style={{ color: '#9ca3af' }}>· {a.pages} page{a.pages === 1 ? '' : 's'} · {(a.fields || []).length} field{(a.fields || []).length === 1 ? '' : 's'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* FINAL STEP - Review & send */}
        {step === steps.length - 1 && step > 0 && (
          <div style={{ maxWidth: 620, margin: '0 auto', padding: '30px 18px' }}>
            <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 14, padding: '20px 22px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingBottom: 14, borderBottom: '1px solid var(--line)' }}>
                <FileSignature size={20} style={{ color: 'var(--pine)' }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 800 }}>{title || 'Untitled envelope'}</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                    {source === 'template' ? `Template: ${tpl?.name}` : `PDF: ${file?.name} · ${fields.length} field${fields.length === 1 ? '' : 's'}`}
                  </div>
                </div>
              </div>
              <div style={{ padding: '14px 0', borderBottom: '1px solid var(--line)' }}>
                {many && (
                  <div data-review-many>
                    <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
                      {people.length} {people.length === 1 ? 'Person' : 'People'}, a Separate Envelope Each
                    </div>
                    {people.slice(0, 8).map((q) => (
                      <div key={q.email} style={{ display: 'flex', alignItems: 'baseline', gap: 10, padding: '4px 0' }}>
                        <span style={{ fontSize: 13, fontWeight: 600, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{q.name}{q.note && <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 400 }}> · {q.note}</span>}</span>
                        <span style={{ fontSize: 12, color: q.error ? 'hsl(var(--color-red))' : 'var(--muted)', overflowWrap: 'anywhere', textAlign: 'right' }}>{q.error ? `Not sent - ${q.error}` : q.email}</span>
                      </div>
                    ))}
                    {people.length > 8 && <div style={{ fontSize: 12, color: 'var(--muted)', paddingTop: 4 }}>and {people.length - 8} more</div>}
                  </div>
                )}
                {!many && (
                <label style={{ ...FL, marginBottom: 10 }}>
                  Recipients{withRoles.length > 1 ? (routing === 'parallel' ? ', All at Once' : ', In Order') : ''}
                </label>
                )}
                {!many && withRoles.map((p, i) => {
                  const cc = NON_SIGNING_ROLES.includes(p.party_role || 'signer');
                  const roleNote = { approver: 'approves, does not sign',
                                     certified_delivery: 'confirms receipt',
                                     cc: 'receives a copy' }[p.party_role || 'signer'];
                  return (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 0' }}>
                      <span style={{ width: 22, height: 22, borderRadius: '50%', background: cc ? 'var(--mist)' : rcolor(i).solid, color: cc ? 'var(--muted)' : '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, flexShrink: 0 }}>{cc ? 'CC' : i + 1}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{p.name}{roleNote && <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 500 }}> · {roleNote}</span>}</span>
                      <span style={{ fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere', textAlign: 'right' }}>{p.email} · {p.kind === 'external' ? 'Outside' : 'Teammate'}{p.access_code ? ', access code' : ''}</span>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: 'grid', gap: 12, paddingTop: 14 }}>
                <div>
                  <label style={FL}>Message to Signers</label>
                  <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }}
                    value={message} onChange={e => setMessage(e.target.value)} placeholder="optional note shown in the email + signing page" />
                </div>
                <div style={{ maxWidth: 220 }}>
                  <label style={FL}>Expires</label>
                  <DateField value={expiresOn} onChange={(d) => setExpiresOn(d || '')} noPast placeholder="No Expiration" title="Expiration date"
                    style={{ width: '100%', height: 36, padding: '0 12px', border: '1px solid var(--line)', borderRadius: 10, background: 'var(--card)', fontSize: 13, boxSizing: 'border-box' }} />
                </div>
              </div>
              <div style={{ display: 'grid', gap: 12, gridTemplateColumns: '2fr 1fr', marginTop: 14 }}>
                <div>
                  <label style={FL}>Document Type</label>
                  <select className="form-input" style={{ width: '100%' }} value={documentClass}
                    onChange={e => setDocumentClass(e.target.value)}>
                    <option value="">Select the type…</option>
                    {docClasses.map(c => (
                      <option key={c.code} value={c.code}>
                        {c.label}{c.electronicPermitted ? '' : ' - cannot be signed electronically'}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={FL}>Governing Law (Optional)</label>
                  <select className="form-input" style={{ width: '100%' }} value={governingLaw}
                    onChange={e => setGoverningLaw(e.target.value)}>
                    <option value="">Not specified</option>
                    {[['CA', 'California'], ['TX', 'Texas'], ['NV', 'Nevada'], ['AZ', 'Arizona'],
                      ['WA', 'Washington'], ['OR', 'Oregon'], ['NY', 'New York'], ['FL', 'Florida'],
                      ['IN', 'India']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </div>
              </div>
              {classBlocked && (
                <div style={{ marginTop: 10, padding: '11px 13px', borderRadius: 10, background: 'hsla(var(--color-red),0.10)', border: '1px solid hsla(var(--color-red),0.35)' }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: 'hsl(var(--color-red))' }}>
                    This cannot be signed electronically
                  </div>
                  <div style={{ fontSize: 12, lineHeight: 1.55, marginTop: 4 }}>
                    {pickedClass.citation}. {pickedClass.note}
                  </div>
                </div>
              )}
              {!governingLaw && !classBlocked && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                  Leave this unset unless the agreement names a governing law. The certificate then
                  cites the federal ESIGN Act and UETA as enacted in the applicable jurisdiction,
                  which holds wherever the parties are.
                </div>
              )}
              {governingLaw === 'CA' && !classBlocked && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                  California: the certificate cites Cal. Civ. Code 1633 et seq. Every signer gets a
                  standalone consent screen before the document opens, whichever law you pick.
                </div>
              )}
              {governingLaw === 'IN' && !classBlocked && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                  India: the certificate cites the Information Technology Act, 2000 instead of
                  UETA. Check that the record is not one the Act's Schedule I excludes.
                </div>
              )}

              {/* Excluded records - the threshold question, asked once, on the
                  last screen before it goes out. ESIGN 15 U.S.C. 7003 and Cal.
                  Civ. Code 1633.3 make an electronic signature legally
                  INEFFECTIVE on these, so no audit trail can rescue one; the
                  server refuses the send without this acknowledgment, and the
                  certificate records who gave it. */}
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
                <label style={{ display: 'flex', gap: 9, alignItems: 'flex-start', cursor: 'pointer' }}>
                  <input type="checkbox" checked={excludedAck} onChange={e => setExcludedAck(e.target.checked)}
                    style={{ width: 15, height: 15, marginTop: 1, flexShrink: 0, accentColor: 'var(--pine)' }} />
                  <span style={{ fontSize: 12, lineHeight: 1.5 }}>
                    I confirm this is not a record that cannot be signed electronically.{' '}
                    <button type="button" onClick={(e) => { e.preventDefault(); setExcludedOpen(o => !o); }}
                      style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'var(--muted)', textDecoration: 'underline', cursor: 'pointer' }}>
                      {excludedOpen ? 'Hide the list' : 'See the list'}
                    </button>
                  </span>
                </label>
                {excludedOpen && (
                  <ul style={{ margin: '10px 0 0', padding: '10px 12px 10px 26px', background: 'var(--mist)', borderRadius: 10, fontSize: 12, lineHeight: 1.6 }}>
                    {excludedCats.map(c => (
                      <li key={c.label} style={{ marginBottom: 3 }}>
                        {c.label} <span style={{ color: 'var(--muted)' }}>- {c.citation}</span>
                      </li>
                    ))}
                    <li style={{ listStyle: 'none', marginLeft: -14, marginTop: 8, color: 'var(--muted)' }}>
                      Send these on paper, or through a notary. This list is a checklist, not legal advice.
                    </li>
                  </ul>
                )}
              </div>
            </div>
            {/* Where the bar has no room beside Send (a phone, most laptops -
                it pushed the step pills onto two rows), the line stands here,
                under the last thing to do. */}
            {!roomyBar && whyLine && <p style={{ margin: '12px 0 0', textAlign: 'center' }}>{whyLine}</p>}
            <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 12, textAlign: 'center' }}>
              {whoHears}
            </p>
          </div>
        )}
      </div>

      {/* Mobile nav: the top bar's job in one row that does not wrap. */}
      {isMobile && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', borderTop: '1px solid var(--line)', background: 'var(--card)', flexShrink: 0 }}>
          <button onClick={requestClose} title="Close" aria-label="Close"
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4, flexShrink: 0 }}>
            <X size={19} />
          </button>
          <span style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 700, color: 'var(--muted)', fontFamily: 'Inter,sans-serif', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {step + 1}/{steps.length} · {steps[step]}
          </span>
          {step > 0 && (
            <button className="secondary-btn" onClick={goBack} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, flexShrink: 0 }}>
              <ChevronLeft size={13} /> Back
            </button>
          )}
          {draftBtn}
          {step < steps.length - 1 ? (
            <button className="primary-btn" onClick={goNext}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, flexShrink: 0, opacity: stepOk() ? 1 : 0.55 }}>
              Next <ChevronRight size={13} />
            </button>
          ) : many ? (
            <button className="primary-btn" onClick={send} disabled={sendBlocked} title={sendTitle}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, flexShrink: 0, opacity: sendBlocked ? 0.6 : 1 }}>
              {busy ? <Spinner size={14} /> : <Send size={13} />} {sendLabel}
            </button>
          ) : (
            <LoadingButton onClick={send} disabled={sendBlocked} title={sendTitle} icon={<Send size={13} />} busyLabel="Sending…" doneLabel="Sent"
              style={{ fontSize: 13, flexShrink: 0, opacity: sendBlocked ? 0.6 : 1 }}>{sendLabel}</LoadingButton>
          )}
        </div>
      )}

      {egnyteOpen && (
        <EgnyteBrowser onClose={() => setEgnyteOpen(false)}
          onPick={(picked) => { setEgnyteOpen(false); pickFile(picked); }} />
      )}
      {pdfEditOpen && file && (
        <PdfEditor file={file} fileName={file.name} toastErr={toastErr}
          onClose={() => setPdfEditOpen(false)}
          onSave={(edited) => { pickFile(edited); toastOk('PDF updated - place the signature fields again.'); }} />
      )}
      {labelFor && fields.find(f => f.id === labelFor) && (
        <FieldLabelModal field={fields.find(f => f.id === labelFor)} onClose={() => setLabelFor(null)}
          onSave={(patch) => setFields(fs => fs.map(f => f.id === labelFor ? { ...f, ...patch } : f))} />
      )}
      {optsFor && fields.find(f => f.id === optsFor) && (
        <FieldOptionsModal field={fields.find(f => f.id === optsFor)} onClose={() => setOptsFor(null)}
          onSave={(options) => setFields(fs => fs.map(f => f.id === optsFor ? { ...f, options } : f))} />
      )}
    </div>
  );
}

// ── Envelope detail: parties progress + audit timeline + actions ──────────────
// An envelope whose documents print pay (offer / promotion letters): only
// Pay & Benefits holders download it or hand out its links (the API 403s).
const PAY_LOCKED_HINT = 'Needs Pay & Benefits access - this envelope shows pay';

export function RequestDetailModal({ requestId, onClose, onChanged, toastOk, toastErr, onSendAgain = null }) {
  const [req, setReq] = useState(null);
  const [busy, setBusy] = useState('');
  const [editPid, setEditPid] = useState(null);
  const [pf, setPf] = useState({ name: '', email: '', access_code: '' });
  const load = () => api.getSignRequest(requestId).then(setReq).catch(e => { toastErr(e?.message || 'Load failed'); onClose(); });
  // NOT useEffect(load, ...) - load returns a Promise, and React 19 would call
  // it as the effect's cleanup on unmount ("l is not a function" crash on close).
  useEffect(() => { load(); }, [requestId]);

  // A link the browser would not copy by itself: one more tap copies it.
  const [toCopy, setToCopy] = useState(null);   // { partyId, url, words }
  const copiedWords = (r) => (r.hasAccessCode
    ? `Link copied. Remember to share the access code (${r.accessCode}) separately.`
    : 'Signing link copied to clipboard.');
  async function copyLink(p) {
    try {
      const asked = api.getSignPartyLink(requestId, p.id);
      const ok = await copyText(() => asked.then(x => x.url));   // in the tap, or a phone refuses it
      const r = await asked;
      if (ok) { setToCopy(null); toastOk(copiedWords(r)); }
      else setToCopy({ partyId: p.id, url: r.url, words: copiedWords(r) });
    } catch (e) { toastErr(e?.message || 'Could not copy the link.'); }
  }
  async function copyAgain() {
    if (await copyText(toCopy.url)) { toastOk(toCopy.words); setToCopy(null); }
    else toastErr('Your browser does not allow copying here.');
  }
  async function saveParty(p) {
    if (busy) return; setBusy('fix');
    try {
      // Blank access code = keep the existing one (omit the key entirely)
      const payload = { name: pf.name, email: pf.email };
      if (pf.access_code.trim()) payload.access_code = pf.access_code.trim();
      await api.correctSignParty(requestId, p.id, payload);
      toastOk('Recipient updated' + (pf.email && pf.email !== p.email ? ' - old link disabled, new invite sent.' : '.'));
      setEditPid(null); load(); onChanged();
    } catch (e) { toastErr(e?.message || 'Could not update the recipient.'); }
    setBusy('');
  }

  async function act(kind, fn, okMsg, isErr) {
    if (busy) return; setBusy(kind);
    try {
      const r = await fn();
      const msg = typeof okMsg === 'function' ? okMsg(r) : okMsg;
      // A call can succeed yet report a bad outcome (e.g. verify returns
      // valid:false = tampered) - that must show as an error, not a green toast.
      if (isErr && isErr(r)) toastErr(msg); else toastOk(msg);
      load(); onChanged();
    }
    catch (e) { toastErr(e?.message || `Could not ${kind}.`); }
    setBusy('');
  }
  // Void (Neil, Oct 30 2026 - hold to confirm): every signer loses the
  // envelope at once and it cannot be reopened, so the dialog names the
  // document and who is still on it, and the confirm is a hold.
  async function voidEnvelope() {
    if (busy || !req) return;
    const who = (req.parties || []).filter(p => p.partyRole !== 'cc').map(p => p.name || p.email).filter(Boolean);
    const signed = (req.parties || []).filter(p => p.partyRole !== 'cc' && p.status === 'signed').length;
    const names = who.length ? who.join(', ') : 'nobody yet';
    const lost = signed ? ` and the ${signed} signature${signed === 1 ? '' : 's'} already collected will not count` : '';
    await dialog.confirm(
      `"${req.title}" will be voided for every recipient. Signers: ${names}.\n\n` +
      `Their signing links stop working${lost}. A voided envelope cannot be reopened - it would have to be sent again.`,
      {
        title: 'Void This Envelope?', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Void Envelope', doneText: 'Voided',
        onConfirm: async () => {
          setBusy('void');
          try { await api.voidSign(requestId); }
          catch (e) { throw new Error(e?.message || 'Could not void.', { cause: e }); }
          finally { setBusy(''); }
          toastOk('Voided.'); load(); onChanged();
        },
      });
  }
  const download = () => act('download', async () => {
    await openFile(() => api.downloadSign(requestId)); return {};
  }, 'Download started.');

  // Change Expiration (12/01/2026): a new last day, or none, for an envelope
  // that is still out. `exp` is the day in the box while the row is open.
  const [exp, setExp] = useState(null);
  // `fromSave`: the Save button (ui/LoadingButton) closes the row itself once
  // its check has been seen, and rolls back when the change did not land.
  async function saveExpiration(day, fromSave = false) {
    if (busy) return false; setBusy('expiration');
    let ok = false;
    try {
      const out = await api.changeSignExpiration(requestId, day);
      toastOk(out.expiresOn ? `Expires ${formatDate(out.expiresOn, out.expiresOn)}.` : 'No expiration date now.');
      if (!fromSave) setExp(null);
      load(); onChanged(); ok = true;
    } catch (e) { toastErr(e?.message || 'Could not change the expiration date.'); }
    setBusy('');
    if (fromSave && !ok) throw new Error('not saved');
    return fromSave ? () => setExp(null) : ok;
  }
  // Send Again: the Send wizard, holding this envelope's document, fields and
  // people. The owner of the wizard takes it from here.
  async function sendAgain() {
    if (busy) return; setBusy('again');
    try { await onSendAgain(req); }
    catch (e) { toastErr(e?.message || 'Could not start that send.'); }
    setBusy('');
  }

  const isMobile = useIsMobile();
  const editingParty = editPid ? (req?.parties || []).find(p => p.id === editPid) : null;
  const expDirty = exp !== null && exp !== (req?.expiresOn || '');
  const dirty = expDirty || (!!editingParty && (pf.name !== editingParty.name || pf.email !== editingParty.email || pf.access_code.trim() !== ''));
  const sm = req ? (REQ_STATUS[reqStatusKey(req)] || REQ_STATUS.pending) : null;
  const signers = (req?.parties || []).filter(p => p.partyRole !== 'cc');
  const signedCount = signers.filter(p => p.status === 'signed').length;
  const pending = req?.status === 'pending';
  const H = { fontSize: 15, fontWeight: 700, color: 'var(--ink)', margin: 0 };
  const actBtn = { fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 };
  return (
    <Modal zIndex={1200} onClose={onClose} isDirty={dirty}
      // Save Changes on the close question saves what is open: the recipient
      // being edited, or the new expiration date.
      onSave={async () => { if (editingParty) await saveParty(editingParty); else if (expDirty) await saveExpiration(exp); onClose(); }}
      title={(
        <span style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <FileSignature size={16} style={{ color: 'var(--pine)', flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{req?.title || '…'}</span>
          </span>
          {/* The state as words in its own color - no pill (Neil, 11/17/2026). */}
          {sm && (
            <span data-envelope-status style={{ fontSize: 13, fontWeight: 600, color: sm.fg }}>
              {sm.label}{pending && signers.length ? `, ${signedCount} of ${signers.length} signed` : ''}
            </span>
          )}
          {/* The record it is about opens from here (12/05/2026) - only one this person may open. */}
          {req?.about?.ref && !dirty && (
            <button type="button" data-envelope-about onClick={() => { onClose(); openRecord(req.about.ref, req.about); }}
              style={{ border: 'none', background: 'none', padding: 0, fontFamily: 'inherit', fontSize: 13, fontWeight: 500, color: 'var(--pine)', cursor: 'pointer', textAlign: 'left' }}>
              About {req.about.label}
            </button>
          )}
        </span>
      )}>
        {!req ? (
          <LoadingState />
        ) : (
          <div className="nx-fill" style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: 24, flex: 1, minHeight: 0 }}>
            {/* The paper, beside who and when (12/01/2026). */}
            {!isMobile && (
              <div style={{ flex: '0 0 44%', minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <EnvelopeDocument requestId={requestId} parties={req.parties || []} live={pending}
                  stamp={`${req.status}:${signedCount}`} />
              </div>
            )}
            <div style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: isMobile ? 'visible' : 'auto' }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
              {pending && <button className="secondary-btn" disabled={!!busy} onClick={() => act('remind', () => api.remindSign(requestId), r => `Reminded ${r.reminded}.`)} style={actBtn}><Bell size={12} /> Remind</button>}
              {req.canSendAgain && onSendAgain && <button className="secondary-btn" disabled={!!busy || req.payLocked} onClick={sendAgain} title={req.payLocked ? PAY_LOCKED_HINT : 'Start a new envelope with this document, its fields and these people'} style={actBtn}>{busy === 'again' ? 'Preparing...' : 'Send Again'}</button>}
              {pending && req.canSend && <button className="secondary-btn" disabled={!!busy} onClick={() => setExp(exp === null ? (req.expiresOn || '') : null)} aria-expanded={exp !== null} style={actBtn}>Change Expiration</button>}
              {pending && <button className="secondary-btn" disabled={!!busy} onClick={voidEnvelope} style={{ ...actBtn, color: 'hsl(var(--color-red))' }}><Ban size={12} /> Void</button>}
              {req.hasFinalPdf && <button className="secondary-btn" disabled={!!busy || req.payLocked} onClick={download} title={req.payLocked ? PAY_LOCKED_HINT : undefined} style={actBtn}><Download size={12} /> Sealed PDF</button>}
              {req.hasFinalPdf && <button className="secondary-btn" disabled={!!busy} onClick={() => act('verify', () => api.verifySign(requestId), r => {
                const doc = r.valid ? 'Document untampered' : '⚠ HASH MISMATCH - document was modified!';
                const chain = !r.chainAvailable ? 'audit chain unavailable (pre-dates this feature)'
                  : r.chainValid ? `audit chain verified across ${r.eventCount} events` : '⚠ AUDIT CHAIN BROKEN';
                return `${doc} · ${chain}.`;
              }, r => !r.valid || (r.chainAvailable && !r.chainValid))} style={actBtn}><ShieldCheck size={12} /> Verify Integrity</button>}
            </div>
            <p data-envelope-dates style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 6px' }}>
              Sent {formatPacificDate(req.createdAt)}
              {pending && (req.expiresOn ? ` - expires ${formatDate(req.expiresOn, req.expiresOn)}` : ' - no expiration date')}
            </p>
            {exp !== null && (
              <div data-nx-noguard={expDirty ? undefined : ''} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', padding: '4px 0 10px' }}>
                <DateField value={exp} onChange={(d) => setExp(d || '')} noPast placeholder="Pick a Date" title="Expiration date"
                  style={{ minWidth: 150, height: 30, padding: '0 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, boxSizing: 'border-box' }} />
                <LoadingButton disabled={(!!busy && busy !== 'expiration') || !expDirty || !exp} onClick={() => saveExpiration(exp, true)} style={{ fontSize: 12, padding: '5px 12px' }}>Save</LoadingButton>
                {req.expiresOn && <button className="secondary-btn" disabled={!!busy} onClick={() => saveExpiration('')} style={{ fontSize: 12, padding: '5px 10px' }}>No Expiration</button>}
                <button className="secondary-btn" disabled={!!busy} onClick={() => setExp(null)} style={{ fontSize: 12, padding: '5px 10px' }}>Cancel</button>
                <span style={{ fontSize: 12, color: 'var(--muted)', flexBasis: '100%' }}>
                  The signers can sign through the whole of that day. Nobody is emailed about the change.
                </span>
              </div>
            )}

            <h3 style={{ ...H, margin: '12px 0 4px' }}>
              Recipients{signers.length > 1 || (req.parties || []).length > 1 ? (req.routing === 'parallel' ? ', All at Once' : ', In Order') : ''}
            </h3>
            {(req.parties || []).map((p, i) => {
              const m = PARTY_STATUS[p.status] || PARTY_STATUS.waiting;
              const cc = p.partyRole === 'cc';
              const fixable = req.status === 'pending' && !['signed', 'declined'].includes(p.status);
              return (
                <div key={i} style={{ borderBottom: '1px solid var(--line)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0' }}>
                    <span style={{ width: 22, height: 22, borderRadius: '50%', background: cc ? 'var(--mist)' : rcolor(i).solid, color: cc ? 'var(--muted)' : '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 800, flexShrink: 0 }}>{cc ? 'CC' : p.ordinal}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>{p.name} <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400 }}>· {p.kind}{cc ? ' · copy only' : ''}{p.hasAccessCode ? ' · 🔒 code' : ''}</span></div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere' }}>{p.email}{p.declineReason && ` - "${p.declineReason}"`}</div>
                    </div>
                    {fixable && p.kind === 'external' && !cc && (
                      <button className="secondary-btn" disabled={!!busy || req.payLocked} onClick={() => copyLink(p)} title={req.payLocked ? PAY_LOCKED_HINT : 'Copy their signing link'}
                        style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 9px' }}><Copy size={11} /> Link</button>
                    )}
                    {toCopy?.partyId === p.id && (
                      <button className="primary-btn" data-tap-to-copy onClick={copyAgain} style={{ fontSize: 12, padding: '4px 9px' }}>Tap to Copy</button>
                    )}
                    {fixable && (
                      <button className="secondary-btn" disabled={!!busy || req.payLocked} title={req.payLocked ? PAY_LOCKED_HINT : 'Fix their name, email or access code'}
                        onClick={() => { setEditPid(editPid === p.id ? null : p.id); setPf({ name: p.name, email: p.email, access_code: '' }); }}
                        style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 9px' }}><Pencil size={11} /> Edit</button>
                    )}
                    <span style={{ fontSize: 12, fontWeight: 700, color: m.fg }}>{p.status === 'signed' && p.signedAt ? `Signed ${formatPacificDate(p.signedAt)}` : cc && p.status !== 'signed' ? '-' : m.label}</span>
                  </div>
                  {editPid === p.id && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '0 0 10px 32px', alignItems: 'center' }}>
                      <input className="form-input" style={{ fontSize: 12, width: 150 }} placeholder="Full name" value={pf.name} onChange={e => setPf(f => ({ ...f, name: e.target.value }))} />
                      <input className="form-input" style={{ fontSize: 12, width: 200 }} placeholder="email@…" value={pf.email} onChange={e => setPf(f => ({ ...f, email: e.target.value }))} />
                      {p.kind === 'external' && !cc && (
                        <input className="form-input" style={{ fontSize: 12, width: 150 }} placeholder="New access code (blank = keep)" maxLength={40}
                          value={pf.access_code} onChange={e => setPf(f => ({ ...f, access_code: e.target.value }))} />
                      )}
                      <button className="primary-btn" disabled={!!busy} onClick={() => saveParty(p)} style={{ fontSize: 12, padding: '5px 12px' }}>Save</button>
                      <button className="secondary-btn" onClick={() => setEditPid(null)} style={{ fontSize: 12, padding: '5px 10px' }}>Cancel</button>
                      <span style={{ fontSize: 11, color: 'var(--muted)', flexBasis: '100%' }}>
                        Changing the email kills their old link and sends a fresh invite.
                      </span>
                    </div>
                  )}
                </div>
              );
            })}

            {req.finalSha256 && (
              <div style={{ marginTop: 14, fontSize: 11, color: 'var(--muted)' }}>
                SHA-256: <code style={{ fontSize: 11, wordBreak: 'break-all' }}>{req.finalSha256}</code>
              </div>
            )}

            {/* A phone has no room beside the trail: the paper sits between
                the recipients and the trail, at a height of its own. */}
            {isMobile && (
              <div style={{ margin: '18px 0 0' }}>
                <h3 style={{ ...H, margin: '0 0 8px' }}>Document</h3>
                <EnvelopeDocument requestId={requestId} parties={req.parties || []} live={pending}
                  stamp={`${req.status}:${signedCount}`} stacked />
              </div>
            )}

            <h3 style={{ ...H, margin: '22px 0 2px' }}>Audit Trail</h3>
            {(req.events || []).map((e, i) => (
              <div key={i} data-envelope-event style={{ padding: '9px 0', borderBottom: '1px solid var(--line)' }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, textTransform: 'capitalize', overflowWrap: 'anywhere' }}>{String(e.type || '').replace(/_/g, ' ')}</span>
                  {/* Pacific time, PDT or PST by the date (Oct 23 2026) - was the raw UTC stamp. */}
                  <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{formatPacificDateTime(e.at, '-')}</span>
                </div>
                {/* An envelope sent before 12/01/2026 wrote "1 parties" on its
                    trail, and the trail is never rewritten: read it right here. */}
                {(e.detail || e.ip) && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, overflowWrap: 'anywhere' }}>{String(e.detail || '').replace(/\b1 parties\b/, '1 party')}{e.ip && ` · ${e.ip}`}</div>}
              </div>
            ))}
            </div>
          </div>
        )}
    </Modal>
  );
}

// ── Main E-Sign tab (lives in the Documents module) ──────────────────────────
// Bell/toast deep-links: navSub 'documents-esign' → Inbox,
// 'documents-esign-requests' → Sent.
const NAV_TAB = { 'documents-esign': 'inbox', 'documents-esign-requests': 'requests' };

export default function ESign({ employees = [], entities = [], prefill = null, navSub = '', onPrefillConsumed, onSentRequest, toastOk, toastErr }) {
  const [sub, setSub] = useState(NAV_TAB[navSub] || 'inbox');
  const [inbox, setInbox] = useState(null);
  const [requests, setRequests] = useState(null);
  const [templates, setTemplates] = useState(null);
  const [signParty, setSignParty] = useState(null);
  // 'documents-esign-send' (the header's Create menu > Send for Signature,
  // Oct 29 2026) opens the wizard - on arrival, and again on a repeat while here.
  const [sendOpen, setSendOpen] = useState(() => navSub === 'documents-esign-send');
  const [sendSeenSub, setSendSeenSub] = useState(navSub);
  if (navSub !== sendSeenSub) {
    setSendSeenSub(navSub);
    if (navSub === 'documents-esign-send') setSendOpen(true);
  }
  const [detailId, setDetailId] = useState(null);
  const [reqSearch, setReqSearch] = useState('');
  const [reqFilter, setReqFilter] = useState('all');
  // Sent Requests you can work from (Neil, 12/01/2026): an order (kept in this
  // browser), a tick on what is still out, Remind for all of them at once.
  const [reqSort, setReqSortRaw] = useState(() => {
    try { const v = localStorage.getItem('nexus.sign.sort'); return SORTS.some(([k]) => k === v) ? v : 'waiting'; } catch { return 'waiting'; }
  });
  const setReqSort = (v) => { setReqSortRaw(v); try { localStorage.setItem('nexus.sign.sort', v); } catch { /* private mode: this visit only */ } };
  const [sortOpen, setSortOpen] = useState(false);
  const sortBtn = useRef(null);
  const [picked, setPicked] = useState(() => new Set());
  const [reminding, setReminding] = useState(false);
  const [drafts, setDrafts] = useState(null);
  const [resumeDraft, setResumeDraft] = useState(null);
  // Send Again (12/01/2026): the wizard's start, made from an envelope - its
  // own PDF with the fields and people that were on it, every one still open
  // to change. Shaped like a draft's payload, which the wizard already reads.
  const [again, setAgain] = useState(null);
  async function sendAgain(req) {
    const a = await api.getSignAgain(req.id);
    const res = await fetch(a.fileUrl);
    if (!res.ok) throw new Error('The document for this envelope could not be opened.');
    const file = new File([await res.blob()], a.fileName || 'document.pdf', { type: 'application/pdf' });
    setAgain({
      again: { file, fromId: req.id },
      draft: { id: '', hasFile: false, payload: {
        source: 'pdf', title: a.title || '', message: a.message || '', routing: a.routing || 'sequential',
        entityId: a.entityId || '', subjectId: a.employeeId ? `e:${a.employeeId}` : a.candidateId ? `c:${a.candidateId}` : '',
        documentClass: a.documentClass || '', governingLaw: a.governingLaw || '', fields: a.fields || [],
        // No access code and no phone: a code belongs to one envelope.
        parties: (a.parties || []).map(p => ({ _rk: p.roleKey, name: p.name || '', email: p.email || '', kind: p.kind || 'internal',
          party_role: p.partyRole || 'signer', access_code: '', phone: '', org: p.org || '', title: p.title || '' })),
      } },
    });
    setDetailId(null);
    setSendOpen(true);
  }

  const loadInbox = () => api.mySignatures().then(setInbox).catch(() => setInbox([]));
  const loadRequests = () => api.getSignRequests().then(setRequests).catch(() => setRequests([]));
  const loadTemplates = () => api.getSignTemplates().then(setTemplates).catch(() => setTemplates([]));
  const loadDrafts = () => api.signDrafts().then(setDrafts).catch(() => setDrafts([]));
  useEffect(() => { loadInbox(); loadRequests(); loadTemplates(); loadDrafts(); }, []);
  // The list, the signing page and the send wizard replace each other in
  // place; each comes in with a short fade, and so does a tab's content.
  const viewRef = useRef(null);
  const tabRef = useRef(null);
  useSwapIn(viewRef, signParty ? 'sign' : sendOpen ? 'send' : 'list');
  useSwapIn(tabRef, sub);
  const inboxIn = useArrival(!!inbox);
  const requestsIn = useArrival(!!requests);
  const draftsIn = useArrival(!!drafts);
  // "Open in Nexus" in a Nexus Sign email carries ?request=<id> and must land
  // ON that envelope, not on a list the recipient then has to search (review
  // section 16). The param is consumed once and stripped, so a refresh or a
  // Back doesn't keep reopening the same modal.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const rid = params.get('request');
    // ?sign=<party> is a signer's own invite (an HR letter emailed to a
    // teammate): straight into their signing screen, not the inbox list.
    const pid = params.get('sign');
    if (!rid && !pid) return;
    if (rid) setDetailId(rid);
    if (pid) setSignParty(pid);
    const url = new URL(window.location.href);
    url.searchParams.delete('request');
    url.searchParams.delete('sign');
    window.history.replaceState(window.history.state, '', url.pathname + url.search);
  }, []);
  useEffect(() => { if (prefill) setSendOpen(true); }, [prefill]);
  // Switching sub-tabs refetches that list - a doc sent (or signed) after mount
  // must show up without leaving the module.
  const switchSub = (id) => {
    setSub(id);
    if (id === 'inbox') loadInbox();
    else if (id === 'requests') loadRequests();
    else loadTemplates();
  };

  // Notification clicks while already mounted: the window event fires even when
  // the app-level view/sub didn't change (repeat clicks - same pattern as the
  // inventory panels). Leaves the send/sign screens alone if one is open.
  useEffect(() => {
    const onNav = (e) => {
      const t = NAV_TAB[e.detail?.sub];
      if (e.detail?.view === 'documents' && t) switchSub(t);
    };
    window.addEventListener('nexus:navigate', onNav);
    return () => window.removeEventListener('nexus:navigate', onNav);
  }, []);

  const myTurnCount = (inbox || []).filter(x => x.myTurn).length;
  // No Templates tab: templates are authored in the Templates module, which is
  // the only place with variables, versioning and Word import - a second list
  // here was a duplicate of it (Sagar, Sep 22 2026). Drafts takes its place.
  const tabs = [
    ['inbox', `Inbox${myTurnCount ? ` (${myTurnCount})` : ''}`],
    ['requests', 'Sent Requests'],
    ['drafts', `Drafts${(drafts || []).length ? ` (${drafts.length})` : ''}`],
  ];

  const empty = (Icon, text, action) => (
    <div style={{ textAlign: 'center', padding: '52px 20px', color: 'var(--muted)' }}>
      <Icon size={36} style={{ opacity: 0.3, marginBottom: 12 }} />
      <p style={{ fontSize: 13, margin: '0 0 16px' }}>{text}</p>
      {action}
    </div>
  );

  const visibleRequests = sortRequests((requests || []).filter(r => {
    if (reqFilter !== 'all' && r.status !== reqFilter) return false;
    const q = reqSearch.trim().toLowerCase();
    if (!q) return true;
    return (r.title || '').toLowerCase().includes(q) ||
      (r.parties || []).some(p => (p.name || '').toLowerCase().includes(q) || (p.email || '').toLowerCase().includes(q));
  }), reqSort);
  // Only what is on screen and still out can be reminded.
  const pickedRows = visibleRequests.filter(r => r.status === 'pending' && picked.has(r.id));
  const togglePick = (id) => setPicked(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  // For the Remind button (ui/LoadingButton): the ticks clear once its check
  // has been seen; nothing reminded at all rolls it back.
  async function remindPicked() {
    if (reminding || !pickedRows.length) return false;
    setReminding(true);
    let ok = 0; const failed = [];
    for (const r of pickedRows) {
      try { await api.remindSign(r.id); ok++; } catch (e) { failed.push(`${r.title} (${e?.message || 'not sent'})`); }
    }
    setReminding(false); loadRequests();
    if (failed.length) toastErr(`${ok} reminded. Not reminded: ${failed.join('; ')}.`);
    else toastOk(`Reminded the signer${ok === 1 ? '' : 's'} on ${ok} envelope${ok === 1 ? '' : 's'}.`);
    if (!ok) throw new Error('none reminded');
    return () => setPicked(new Set());
  }
  const exportCsv = () => {
    const d = new Date();
    const stamp = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${d.getFullYear()}`;
    downloadCsv(`Sent Requests - ${stamp}.csv`, requestsCsv(visibleRequests));
  };
  // The few days before an envelope runs out, as words on the row's own line.
  const expiryWords = (expiresOn, status = 'pending') => {
    if (!expiresOn || status !== 'pending') return '';
    const dayNum = ms => Math.floor(ms / 86400000);
    const days = dayNum(new Date(`${expiresOn}T00:00:00Z`).getTime()) - dayNum(Date.now());
    if (days < 0 || days > 3) return '';
    return days <= 0 ? 'expires today' : `expires in ${days} day${days === 1 ? '' : 's'}`;
  };

  // Signing + send wizard REPLACE the tab content in place - the Nexus
  // sidebar/header and HR tabs stay put (not a full-screen portal).
  if (signParty) return (
    <div ref={viewRef}>
      <SignModal partyId={signParty} toastOk={toastOk} toastErr={toastErr}
        onClose={() => setSignParty(null)} onDone={() => { setSignParty(null); loadInbox(); loadRequests(); }} />
    </div>
  );
  if (sendOpen) return (
    <div ref={viewRef}>
    <SendWizard templates={templates || []} employees={employees} entities={entities}
      prefill={resumeDraft ? { draft: resumeDraft } : again || prefill}
      onPrefillConsumed={onPrefillConsumed} toastOk={toastOk} toastErr={toastErr}
      onClose={() => { setSendOpen(false); setResumeDraft(null); setAgain(null); onPrefillConsumed?.(); loadDrafts(); }}
      onSent={(sent, info) => {
        loadRequests(); loadInbox();
        // A draft that was sent is not a draft any more.
        if (resumeDraft?.id) api.deleteSignDraft(resumeDraft.id).catch(() => {});
        setResumeDraft(null);
        onSentRequest?.(sent);
        // Land on what was just sent (Neil, 12/01/2026): Sent Requests with
        // the new envelope open - not an Inbox that has nothing to do with it.
        // Send To Many made several: the list itself is the place to land.
        setSub('requests');
        if (sent?.id && !info?.many) setDetailId(sent.id);
      }} />
    </div>
  );

  return (
    <div ref={viewRef}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        <div className="scroll-tabs" data-tour="documents-esign-tabs" style={{ display: 'flex', gap: 4, flex: 1, borderBottom: '1px solid var(--line)' }}>
          {tabs.map(([id, label]) => (
            <button key={id} onClick={() => switchSub(id)}
              style={{ padding: '9px 14px', fontSize: 13, fontWeight: 600, fontFamily: 'Inter,sans-serif', background: 'none', border: 'none', borderBottom: `2px solid ${sub === id ? 'var(--pine)' : 'transparent'}`, color: sub === id ? 'var(--ink)' : 'var(--muted)', cursor: 'pointer', whiteSpace: 'nowrap', marginBottom: -1 }}>
              {label}
            </button>
          ))}
        </div>
        <button className="primary-btn" data-tour="documents-send" onClick={() => setSendOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <Send size={13} /> Send for Signature
        </button>
      </div>

      <div ref={tabRef}>
      {sub === 'inbox' && (
        !inbox ? <SkeletonBlocks count={3} height={62} borderRadius={12} />
        : inbox.length === 0 ? empty(FileSignature, 'Nothing awaiting your signature.')
        : inbox.map((item, i) => {
          const soon = expiryWords(item.expiresOn);
          return (
          <div key={item.partyId} className={riseClass(inboxIn)} data-inbox-row
            style={{ ...riseStyle(inboxIn, i), display: 'flex', alignItems: 'center', gap: 12, padding: '13px 4px', borderBottom: '1px solid var(--line)', borderTop: i === 0 ? '1px solid var(--line)' : 'none' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                {item.myTurn && <span style={{ color: 'hsl(var(--color-orange))', fontWeight: 600 }}>Your turn to sign</span>}
                {item.myTurn && ' · '}from {item.from}
                {item.expiresOn && (soon
                  ? <span style={{ color: 'var(--dk-amber-ink, #b45309)', fontWeight: 600 }}> · {soon}</span>
                  : ` · expires ${formatDate(item.expiresOn, item.expiresOn)}`)}
              </div>
            </div>
            {item.myTurn
              ? <button className="primary-btn" onClick={() => setSignParty(item.partyId)} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>Review &amp; Sign <ChevronRight size={13} /></button>
              : <span style={{ fontSize: 12, color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Clock size={12} /> Waiting on others</span>}
          </div>
          );
        })
      )}

      {sub === 'requests' && (
        !requests ? <SkeletonBlocks count={3} height={62} borderRadius={12} />
        : requests.length === 0 ? empty(Send, 'No signature requests yet.',
            <button className="primary-btn" onClick={() => setSendOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Send size={13} /> Send Your First</button>)
        : (
          <>
            <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: '1 1 220px', maxWidth: 320 }}>
                <Search size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
                <input className="form-input" style={{ width: '100%', fontSize: 13, paddingLeft: 30 }}
                  placeholder="Search title or recipient…" value={reqSearch} onChange={e => setReqSearch(e.target.value)} />
              </div>
              <div className="scroll-tabs" style={{ display: 'flex', gap: 4 }}>
                {[['all', 'All'], ['pending', 'Awaiting'], ['completed', 'Completed'], ['declined', 'Declined'], ['voided', 'Voided'], ['expired', 'Expired']].map(([v, l]) => (
                  <button key={v} onClick={() => setReqFilter(v)}
                    style={{ padding: '5px 12px', borderRadius: 16, fontSize: 12, fontWeight: 700, fontFamily: 'Inter,sans-serif', cursor: 'pointer', whiteSpace: 'nowrap',
                      border: reqFilter === v ? '1.5px solid var(--pine)' : '1.5px solid var(--line)',
                      background: reqFilter === v ? 'hsla(var(--color-green),0.1)' : 'var(--card)',
                      color: reqFilter === v ? 'var(--pine)' : 'var(--muted)' }}>
                    {l}{v !== 'all' && ` (${requests.filter(r => r.status === v).length})`}
                  </button>
                ))}
              </div>
              <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {pickedRows.length > 0 && (
                  <>
                    <span aria-live="polite" style={{ fontSize: 13, color: 'var(--muted)' }}>{pickedRows.length} selected</span>
                    <LoadingButton className="secondary-btn" onClick={remindPicked} busyLabel="Reminding…" doneLabel="Reminded" style={{ fontSize: 13 }}>
                      {`Remind ${pickedRows.length}`}
                    </LoadingButton>
                  </>
                )}
                <button ref={sortBtn} className="secondary-btn" onClick={() => setSortOpen(o => !o)} aria-haspopup="menu" aria-expanded={sortOpen} title="Order"
                  style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {SORTS.find(([k]) => k === reqSort)?.[1]} <ChevronDown size={13} />
                </button>
                <AnchoredMenu anchorRef={sortBtn} open={sortOpen} onClose={() => setSortOpen(false)} align="end" minWidth={180} aria-label="Order"
                  style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 9, boxShadow: 'var(--shadow-lg)', padding: 5 }}>
                  {SORTS.map(([k, label]) => (
                    <button key={k} type="button" role="menuitemradio" aria-checked={reqSort === k} onClick={() => { setReqSort(k); setSortOpen(false); }}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: '8px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit', color: 'var(--ink)', fontWeight: reqSort === k ? 700 : 400 }}>
                      <span style={{ width: 14, display: 'inline-flex' }}>{reqSort === k && <Check size={13} />}</span>{label}
                    </button>
                  ))}
                </AnchoredMenu>
                <button className="secondary-btn" onClick={exportCsv} disabled={!visibleRequests.length} title="The rows on screen, as a spreadsheet" style={{ fontSize: 13 }}>Download CSV</button>
              </div>
            </div>
            {visibleRequests.length === 0 && (
              <div style={{ textAlign: 'center', padding: '30px 16px', fontSize: 13, color: 'var(--muted)' }}>
                Nothing matches - clear the search or pick another status.
              </div>
            )}
            {/* Rows parted by hairlines; the state is words on the row's own
                line - whose turn it is and for how long - never a pill or a
                colored bar (Neil, 11/17/2026). */}
            <div style={{ borderTop: visibleRequests.length ? '1px solid var(--line)' : 'none' }}>
            {visibleRequests.map((r, i) => {
              const m = REQ_STATUS[reqStatusKey(r)] || REQ_STATUS.pending;
              const total = signersOf(r).length;
              const out = r.status === 'pending';
              const soon = expiryWords(r.expiresOn, r.status);
              return (
                <div key={r.id} onClick={() => setDetailId(r.id)} className={riseClass(requestsIn)} data-sent-row
                  style={{ ...riseStyle(requestsIn, i), display: 'flex', alignItems: 'center', gap: 12, padding: '13px 4px', borderBottom: '1px solid var(--line)', cursor: 'pointer' }}>
                  <span style={{ width: 18, display: 'flex', flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                    {out && <input type="checkbox" checked={picked.has(r.id)} onChange={() => togglePick(r.id)} aria-label={`Select ${r.title}`} style={{ width: 16, height: 16, margin: 0, cursor: 'pointer', accentColor: 'var(--pine)' }} />}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3, overflowWrap: 'anywhere' }}>
                      <span data-sent-state style={{ color: m.fg, fontWeight: 600 }}>{stateLine(r)}</span>
                      {' '}· {signedCount(r)} of {total} signed · sent {formatPacificDate(r.createdAt)}
                      {r.routing === 'parallel' && ' · all at once'}
                      {soon && <span style={{ color: 'var(--dk-amber-ink, #b45309)', fontWeight: 600 }}> · {soon}</span>}
                    </div>
                  </div>
                  <ChevronRight size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                </div>
              );
            })}
            </div>
          </>
        )
      )}

      {sub === 'drafts' && (
        !drafts ? <SkeletonBlocks count={3} height={62} borderRadius={12} />
        : drafts.length === 0
          ? empty(FilePlus2, 'No drafts. A send you save from the wizard waits here until you finish it.',
              <button className="primary-btn" onClick={() => setSendOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Send size={13} /> Send for Signature</button>)
          : (
            <>
              {drafts.map((d, i) => (
                <div key={d.id} className={riseClass(draftsIn)} data-draft-row
                  style={{ ...riseStyle(draftsIn, i), display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '12px 4px', borderBottom: '1px solid var(--line)', borderTop: i === 0 ? '1px solid var(--line)' : 'none' }}>
                  <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title}</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {d.recipients} recipient{d.recipients === 1 ? '' : 's'} · saved {formatDateTime(d.updatedAt)}
                    </div>
                  </div>
                  <button className="primary-btn" onClick={() => { setResumeDraft(d); setSendOpen(true); }}
                    style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 14px' }}>
                    Resume <ChevronRight size={13} />
                  </button>
                  <button title="Delete this draft" aria-label={`Delete the draft ${d.title}`}
                    onClick={() => dialog.confirm(`Delete the draft "${d.title}"? This can't be undone.`, {
                      title: 'Delete Draft?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Delete', doneText: 'Deleted',
                      onConfirm: async () => {
                        try { await api.deleteSignDraft(d.id); loadDrafts(); toastOk('Draft deleted.'); }
                        catch (e) { throw new Error(e?.message || 'Could not delete that draft.', { cause: e }); }
                      },
                    })}
                    style={{ background: 'none', border: 'none', borderRadius: 8, cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 7 }}><Trash2 size={14} /></button>
                </div>
              ))}
            </>
          )
      )}

      </div>

      {detailId && <RequestDetailModal requestId={detailId} toastOk={toastOk} toastErr={toastErr}
        onClose={() => setDetailId(null)} onChanged={loadRequests} onSendAgain={sendAgain} />}
    </div>
  );
}
