// The review of an HR packet built from Documents (Neil, Oct 14): "then the HR
// manager has to verify that it's all accurate". Every document generated for
// the person, as it will be signed; what HR picked and the person's details
// (both correctable here - the documents regenerate); who signs, in order;
// and Verify And Send, which only the verifier sees. Nothing reaches the
// person before the verifier sends it.
//
// Laid out as the three things the verifier does (Pranshu, Oct 15: "simple,
// spacious"): 1 read the documents, 2 check what is printed in them, 3 confirm
// and send. One Edit for everything printed, not one per box.
//
// GET .../review is a pure read: when it reports a document out of date (a
// template was published meanwhile) this screen asks for one regenerate and
// reloads - it never treats the read as a writer.
import { useEffect, useRef, useState } from 'react';
import { X, FileText, Eye, Send, Ban, CheckCircle, AlertTriangle, Pencil, Lock, RefreshCw, Copy, Mail, PenTool, Info, Printer, Plus, FilePlus, Upload } from 'lucide-react';
import { api } from '../api';
import { formatDate, formatDateTime, formatHHMM } from '../lib/datetime';
import { Spinner, LoadingState } from './AsyncState';
import PdfFrame from './PdfFrame';
import DetailsFormFields from './DetailsFormFields';
import PhoneField from './PhoneField';
import { formatPhone } from '../lib/phone';
import { copyText } from '../lib/copyText';
import { GENDERS } from '../lib/genders';
import SignOnceModal from './SignOnceModal';
import OwnWordingBuilder from './hiring/OwnWordingBuilder';
import AddDocumentsSheet from './hiring/AddDocumentsSheet';
import { REPORTS_TO } from './OfferModal';
import { DateField } from '../tasks/components';
import { payFrequencyOptions } from '../lib/payFrequency';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';

// What is printed shows the date as the document prints it - MM/DD/YYYY -
// whatever the reader's own Profile > Date Format (Neil, 11/04/2026).
const printed = (iso) => formatDate(iso, '', undefined, 'MM/DD/YYYY');

// Print And Send (11/04/2026): the documents to sign in person, saved as a PDF to print.
export async function savePrintCopy(eventId) {
  const { blob, filename } = await api.printInPerson(eventId);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename || 'To Sign.pdf';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const lbl = { fontSize: 13, fontWeight: 600, color: 'var(--ink)', display: 'block', margin: '0 0 5px' };
const h3 = { fontSize: 15, fontWeight: 800, margin: '24px 0 10px', color: 'var(--ink)', display: 'flex', alignItems: 'center', gap: 10 };
const num = (n) => <span style={{ width: 22, height: 22, borderRadius: 11, background: 'var(--pine)', color: '#fff', fontSize: 12, fontWeight: 800, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{n}</span>;
const card = { border: '1px solid var(--line)', borderRadius: 12, padding: '12px 14px' };
const DAY_LABELS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];
const STATUS_LABEL = { intake: 'Waiting On Details', review: 'Ready For Review', awaiting_sender: 'Awaiting Company Sign-Off', sent: 'Out For Signature', completed: 'Fully Signed', declined: 'Declined', voided: 'Voided', expired: 'Expired' };

const Problem = ({ children }) => (
  <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', background: 'hsla(var(--color-orange),0.1)', color: 'hsl(var(--color-orange))', borderRadius: 10, padding: '9px 12px', fontSize: 13, marginTop: 8 }}>
    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} /><span>{children}</span>
  </div>
);
const Chip = ({ tone = 'gray', children }) => (
  <span style={{ padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap',
    background: tone === 'gray' ? 'var(--mist)' : `hsla(var(--color-${tone}),0.12)`,
    color: tone === 'gray' ? 'var(--muted)' : `hsl(var(--color-${tone}))` }}>{children}</span>
);
const Row = ({ k, v }) => (
  <div style={{ display: 'flex', gap: 10, fontSize: 13, padding: '4px 0' }}>
    <span style={{ width: 120, flexShrink: 0, color: 'var(--muted)' }}>{k}</span>
    <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{v || <span style={{ color: 'var(--muted)' }}>-</span>}</span>
  </div>
);
const Locked = () => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--muted)' }}><Lock size={12} /> Pay & Benefits access needed</span>;

function DocPreview({ eventId, doc, onClose, toastErr }) {
  const [pdf, setPdf] = useState(null);
  useEffect(() => {
    let live = true;
    (doc.load ? doc.load() : api.packetDocumentPdf(eventId, doc.documentId))
      .then(({ blob }) => { if (live) setPdf(blob); })
      .catch(e => { toastErr?.(e?.message || 'Could not open the document.'); onClose(); });
    return () => { live = false; };
  }, [eventId, doc.documentId]);   // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()} style={{ zIndex: 4200 }}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', fontFamily: 'Inter,sans-serif' }}>
        <div style={{ padding: '12px 18px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0, fontWeight: 800, fontSize: 14 }}>{doc.title}</div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        {pdf ? <PdfFrame title={doc.title} blob={pdf} style={{ flex: 1, border: 'none', borderRadius: '0 0 16px 16px' }} />
          : <LoadingState />}
      </div>
    </div>
  );
}

export default function PacketReview({ eventId, onClose, onChanged, toastOk, toastErr }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [preview, setPreview] = useState(null);
  const [editing, setEditing] = useState(false);       // everything printed, edited together
  const [form, setForm] = useState({});
  const [checked, setChecked] = useState(false);
  // Optional (Pranshu, 11/04/2026): signed in person on paper instead of electronically.
  const [inPerson, setInPerson] = useState(false);
  // Unfilled details sent on purpose for the new hire to fill while signing (12/07/2026).
  const [anyLeft, setAnyLeft] = useState(false);
  const [signing, setSigning] = useState(null);        // a Signs Once step being signed (Oct 14)
  const [rewording, setRewording] = useState(null);    // the job description being reworded for this candidate (12/09/2026)
  const [adding, setAdding] = useState(false);          // the Add a Document list is open
  const regenerated = useRef(false);
  const uploadRef = useRef(null);

  const load = () => api.getPacketReview(eventId).then(setData).catch(e => { toastErr?.(e?.message || 'Could not load the packet.'); onClose(); });
  useEffect(() => { load(); }, [eventId]);   // eslint-disable-line react-hooks/exhaustive-deps
  // A template was published while this packet waited: regenerate once, then reload.
  useEffect(() => {
    if (!data?.outdated || data.event?.status !== 'review' || regenerated.current) return;
    regenerated.current = true;
    api.regeneratePacket(eventId).then(d => { setData(d); setChecked(false); }).catch(() => {});
  }, [data, eventId]);

  if (!data) {
    return (
      <Shell onClose={onClose} title="Packet" sub="">
        <LoadingState />
      </Shell>
    );
  }
  const ev = data.event || {};
  const o = data.offer || {};
  const d = data.details || {};
  const v = data.verifier || {};
  const inReview = ev.status === 'review';
  const isHire = ['offer', 'hire'].includes(ev.kind);      // the offer letter reads like a hire (Oct 14)
  // An offer only asks "do you accept?" - the emergency contact and permanent
  // address come later, on the hiring packet's form (Neil, Oct 22).
  const isOffer = ev.kind === 'offer';
  const first = (ev.subjectName || '').split(' ')[0] || 'them';
  // An offer's Additional Documents: shown while they can still be added, and afterwards when there are any.
  const added = o.addedDocs || [];
  // A promotion letter takes them too (Neil, 12/18/2026: "you now drive company truck 1") - there they
  // go out WITH the letter, so they are listed among its own documents above, where Remove is.
  // A separation package the same (Pranshu, 12/24/2026).
  const withLetter = ['promotion', 'separation'].includes(ev.kind);
  const main = ev.kind === 'separation' ? 'package' : 'letter';
  const showAdded = (ev.kind === 'offer' && (ev.status === 'review' || added.length > 0)) || (withLetter && ev.status === 'review');
  const leftOver = data.leftForThem || [];
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const startEdit = () => {
    setEditing(true);
    setForm({ ...d, answers: Object.fromEntries((data.answers || []).filter(a => a.key).map(a => [a.key, a.value])),
      start_date: o.startDate || '', offer_expires: o.offerExpires || '', work_start: o.workStart || '', work_end: o.workEnd || '',
      work_days: o.workDays || [], timings_text: o.timingsText || '', pay_text: data.payValues?.salary || '',
      pay_base: data.pay?.base ?? '', pay_basis: data.pay?.payBasis || 'salary', pay_frequency: data.pay?.frequency || 'biweekly' });
  };
  async function saveEdit() {
    setBusy('save');
    try {
      const { start_date, offer_expires, work_start, work_end, work_days, timings_text, pay_text, pay_base, pay_basis, pay_frequency, ...details } = form;
      // The amount is what People records; the words are only what the letter prints.
      const was = data.pay || {};
      const payChanged = isHire && data.pay !== undefined && (String(pay_base).trim() !== String(was.base ?? '')
        || (String(pay_base).trim() && (pay_basis !== (was.payBasis || 'salary') || (pay_basis === 'salary' && pay_frequency !== (was.frequency || 'biweekly')))));
      const body = {
        details,
        inputs: { start_date, offer_expires, work_start, work_end, work_days, timings_text },
        ...(data.pay !== undefined && pay_text !== (data.payValues?.salary || '')
          ? { pay_values: { ...(data.payValues || {}), salary: pay_text } } : {}),
        ...(payChanged ? { pay: String(pay_base).trim() ? { base: Number(pay_base), payBasis: pay_basis, frequency: pay_basis === 'salary' ? pay_frequency : '' } : null } : {}),
      };
      setData(await api.patchPacketValues(eventId, body));
      setEditing(false); setChecked(false);
      toastOk?.('Saved - the documents were regenerated.');
    } catch (e) { toastErr?.(e?.message || 'Could not save.'); }
    setBusy('');
  }
  async function send() {
    setBusy('send');
    try {
      // Hiring documents are employment records - never a record excluded from
      // electronic signature - so Nexus confirms that itself (excluded_ack).
      const out = await api.verifyAndSendPacket(eventId, { excluded_ack: true, seen: data.seen, ...(inPerson ? { in_person: true } : {}),
        ...(leftOver.length > 0 && anyLeft ? { any_left: true } : {}) });
      if (inPerson) {
        try { await savePrintCopy(eventId); } catch (e) { toastErr?.(e?.message || 'Verified - print it from the card.'); }
      }
      onChanged?.();
      onClose();
      // Verify is a check, never a signature: the person signs first and the
      // company countersigns after them (Neil, Oct 22 2026).
      toastOk?.(inPerson ? `Verified - print it, have ${ev.subjectName} sign it in person, then click Upload Signed Copy on their card.`
        : out.status === 'sent' ? `Sent - ${ev.subjectName} has been emailed the documents to sign.` : 'Sent for signature.');
    } catch (e) {
      toastErr?.(e?.message || 'Could not send the packet.');
      load();
    }
    setBusy('');
  }
  // Additional Documents (Pranshu, 12/18/2026): added for this hire on the review, sent with the hiring packet.
  async function saveAdded(ids, ok) {
    setBusy('added');
    try {
      setData(await api.patchPacketValues(eventId, { inputs: { extra_docs: ids } }));
      setAdding(false);
      setChecked(false);          // what goes out changed: it is checked again
      toastOk?.(ok);
    } catch (e) { toastErr?.(e?.message || 'Could not save the documents.'); }
    setBusy('');
  }

  // Upload a PDF for this hire alone - never in Documents (Neil, 12/22/2026).
  async function uploadAdded(file) {
    if (!file) return;
    setBusy('added');
    try {
      setData(await api.uploadAddedDocument(eventId, file));
      setChecked(false);
      toastOk?.(`${file.name} added for this hire only.`);
    } catch (e) { toastErr?.(e?.message || 'Could not upload the document.'); }
    setBusy('');
  }

  // Back to the template's wording for this candidate (it was a button in the old short editor).
  async function backToTemplate(doc) {
    setBusy('wording');
    try {
      setData(await (doc.added ? api.saveAddedWording : api.saveOwnWording)(eventId, doc.documentId, null));
      setChecked(false);
      toastOk?.('The template\'s wording is back on this offer.');
    } catch (e) { toastErr?.(e?.message || 'Could not put the wording back.'); }
    setBusy('');
  }

  async function askAgain() {
    setBusy('ask');
    try {
      const asked = api.reopenPacketIntake(eventId);
      const copied = copyText(() => asked.then(o => o.intakeUrl)).catch(() => false);   // in the tap, or a phone refuses it
      const out = await asked;
      toastOk?.(`A fresh link was emailed to ${out.subjectEmail}${await copied ? ' (and copied)' : ''} - the old one no longer works.`);
      load();
    } catch (e) { toastErr?.(e?.message || 'Could not send the link.'); }
    setBusy('');
  }
  // Void is held (Hold to confirm, Neil, Oct 30 2026): a refusal rewinds the
  // button with the reason; the review closes once the check has shown.
  async function voidIt() {
    setBusy('void');
    try { await api.voidLifeEvent(eventId); toastOk?.('Packet voided - nothing was sent.'); }
    catch (e) { throw new Error(e?.message || 'Could not void it.', { cause: e }); }
    finally { setBusy(''); }
  }

  const field = (label, key, props = {}) => (
    <div><label style={lbl} htmlFor={`rv-${key}`}>{label}</label>
      <input id={`rv-${key}`} className="form-input" style={{ width: '100%' }} value={form[key] || ''} onChange={e => set(key, e.target.value)} {...props} /></div>
  );
  // A phone is the one phone box (Neil, 12/29/2026); opening it changes nothing.
  const phoneBox = (label, key) => (
    <div><label style={lbl} htmlFor={`rv-${key}`}>{label}</label>
      <PhoneField id={`rv-${key}`} value={form[key] || ''} onChange={x => set(key, x)} ariaLabel={label} compact /></div>
  );
  const dateBox = (label, key) => (
    <div><label style={lbl}>{label}</label>
      <DateField value={form[key] || ''} onChange={x => set(key, x || '')} placeholder="Pick a date" title={label} birth={key === 'dob'} style={{ width: '100%' }} /></div>
  );
  const todo = ev.status === 'intake' ? `Waiting for ${first} to fill in their details - the documents are generated the moment they do.`
    : inReview && data.isVerifier ? 'Read each document, check what is printed in it, then confirm and send.'
      : inReview ? `Waiting for ${v.name || 'the verifier'} (${v.roleLabel || 'HR'})${isOffer ? ' or whoever made the offer' : ''} to check and send it.`
        : `Sent${ev.verifiedBy ? ` after ${ev.verifiedBy} checked it` : ''}. What went out is in Nexus Sign and is never edited.`;

  return (
    <Shell onClose={onClose} title={`${ev.title || 'Packet'} - ${ev.subjectName || ''}`}
      sub={todo} status={STATUS_LABEL[ev.status] || ev.status}>
      <div style={{ overflowY: 'auto', flex: 1, padding: '0 28px 20px' }}>
        {ev.status === 'intake' && (
          <div style={{ ...card, background: 'var(--mist)', fontSize: 13, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 18 }}>
            <Mail size={15} style={{ color: 'var(--muted)' }} />
            <span style={{ flex: 1, minWidth: 200 }}>Their link went to {ev.subjectEmail}.</span>
            <button type="button" className="secondary-btn" onClick={askAgain} disabled={!!busy} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              {busy === 'ask' ? <Spinner size={12} /> : <Copy size={12} />} Send Link Again
            </button>
          </div>
        )}

        {/* 1. The documents - the thing being checked, first and largest. */}
        <h3 style={h3}>{num(1)} Read the documents</h3>
        {(data.documents || []).length === 0 && <div style={{ fontSize: 13, color: 'var(--muted)' }}>No documents yet.</div>}
        {(data.documents || []).map((doc, i) => (
          <div key={doc.documentId} style={{ ...card, display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8, flexWrap: 'wrap' }}>
            <span style={{ width: 22, color: 'var(--muted)', fontWeight: 700, fontSize: 13 }}>{i + 1}</span>
            <FileText size={18} style={{ color: 'var(--pine)', flexShrink: 0 }} />
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 700 }}>{doc.title}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                {doc.templateName} v{doc.templateVersion}{doc.publishedAt ? ` - published ${formatDateTime(doc.publishedAt)}${doc.publishedBy ? ` by ${doc.publishedBy}` : ''}` : ''}
              </div>
              {(doc.printsPay || doc.outdated || doc.unresolved?.length > 0) && (
                <div style={{ display: 'flex', gap: 5, marginTop: 5, flexWrap: 'wrap' }}>
                  {doc.printsPay && <Chip tone="blue">Shows Pay</Chip>}
                  {doc.outdated && <Chip tone="orange">Updating...</Chip>}
                  {doc.unresolved?.length > 0 && <Chip tone="orange">{doc.unresolved.length} Unfilled</Chip>}
                </div>
              )}
              {doc.reworded && (
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 5 }}>
                  Reworded for {first} only - the template in Documents is unchanged.{' '}
                  {doc.canReword && <button type="button" disabled={!!busy} onClick={() => backToTemplate(doc)}
                    style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'hsl(var(--color-blue))', textDecoration: 'underline', fontFamily: 'inherit' }}>
                    Use The Template&apos;s Wording
                  </button>}
                </div>
              )}
              {/* Not on the intake form: the new hire types these in the document while signing (Nov 3 2026). */}
              {doc.atSigning?.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 5 }} data-testid={`at-signing-${doc.documentId}`}>
                  Filled by them while signing: {doc.atSigning.join(', ')}
                </div>
              )}
            </div>
            {doc.canReword && doc.canOpen && (
              <button type="button" className="secondary-btn" onClick={() => setRewording(doc)} disabled={!!busy || !!editing}
                title={`Change the wording for ${first} only`} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Pencil size={13} /> Edit For {first}
              </button>
            )}
            {withLetter && inReview && added.some(a => a.id === doc.templateId) && (
              <button type="button" className="secondary-btn" disabled={!!busy || !!editing} aria-label={`Remove ${doc.templateName || doc.title}`}
                onClick={() => saveAdded(added.filter(a => a.id !== doc.templateId).map(a => a.id), `${doc.templateName || 'The document'} taken off.`)}
                style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><X size={13} /> Remove</button>
            )}
            {doc.canOpen
              ? <button type="button" className="primary-btn" onClick={() => setPreview(doc)} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Eye size={13} /> Open</button>
              : <span style={{ fontSize: 12, color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Lock size={12} /> Needs Pay & Benefits Access</span>}
          </div>
        ))}
        {data.outdated && <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}><RefreshCw size={12} /> A template was updated - refreshing the documents...</div>}

        {/* 2. On an offer: what else this hire gets (Pranshu, 12/18/2026: "the same like Read the documents"). */}
        {showAdded && (
          <>
            <h3 style={h3}>
              {num(2)} Additional documents <span style={{ fontWeight: 500, fontSize: 13, color: 'var(--muted)' }}>(optional)</span>
              {inReview && (
                <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="secondary-btn" onClick={() => setAdding(true)} disabled={!!busy || !!editing}
                    style={{ fontSize: 13, padding: '4px 12px', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={12} /> Add a Document</button>
                  <button type="button" className="secondary-btn" onClick={() => uploadRef.current?.click()} disabled={!!busy || !!editing}
                    style={{ fontSize: 13, padding: '4px 12px', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    {busy === 'added' ? <Spinner size={12} /> : <Upload size={12} />} Upload a PDF</button>
                  <input ref={uploadRef} type="file" accept="application/pdf,.pdf" hidden aria-label="Upload a PDF for this hire"
                    onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; uploadAdded(file); }} />
                </span>
              )}
            </h3>
            {withLetter && (
              <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
                {added.length ? `${added.length} added - listed with the ${main} above, where each can be edited for ${first} or removed.`
                  : ev.kind === 'separation' ? `None. Add one when ${first} needs something more - a benefits notice, an agreement. It goes out with the package.`
                    : `None. Add one when the change comes with something more - a new duty, an addendum. It goes out with the letter, for ${first} to sign.`}
              </div>
            )}
            {!withLetter && added.length === 0 && (
              <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
                None. Add one when {first} needs something outside the role&apos;s usual documents - an addendum, for example. It goes out with {o.packetName || 'the hiring packet'}, once the offer is signed.
              </div>
            )}
            <div role="list" aria-label="Additional documents">
              {!withLetter && added.map((doc, i) => (
                <div key={doc.id} role="listitem" style={{ ...card, display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8, flexWrap: 'wrap' }}>
                  <span style={{ width: 22, color: 'var(--muted)', fontWeight: 700, fontSize: 13 }}>{(data.documents || []).length + i + 1}</span>
                  <FilePlus size={18} style={{ color: 'var(--pine)', flexShrink: 0 }} />
                  <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700 }}>{doc.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>For {first} only - goes out with {o.packetName || 'the hiring packet'}, once the offer is signed</div>
                    {doc.reworded && (
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 5 }}>
                        Reworded for {first} only - the template in Documents is unchanged.{' '}
                        {inReview && <button type="button" disabled={!!busy} onClick={() => backToTemplate({ documentId: doc.id, added: true })}
                          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'hsl(var(--color-blue))', textDecoration: 'underline', fontFamily: 'inherit' }}>
                          Use The Template&apos;s Wording
                        </button>}
                      </div>
                    )}
                  </div>
                  {/* The same Edit as the offer's own documents (Pranshu, 12/18/2026) - a PDF has no wording to edit. */}
                  {inReview && !doc.isPdf && (
                    <button type="button" className="secondary-btn" disabled={!!busy || !!editing} title={`Change the wording for ${first} only`}
                      onClick={() => setRewording({ documentId: doc.id, templateName: doc.name, title: doc.name, added: true })}
                      style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Pencil size={13} /> Edit For {first}</button>
                  )}
                  {inReview && (
                    <button type="button" className="secondary-btn" disabled={!!busy || !!editing} aria-label={`Remove ${doc.name}`}
                      onClick={() => saveAdded(added.filter(x => x.id !== doc.id).map(x => x.id), `${doc.name} taken off.`)}
                      style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><X size={13} /> Remove</button>
                  )}
                </div>
              ))}
            </div>
          </>
        )}

        {/* What is printed - one summary, one Edit. */}
        <h3 style={h3}>
          {num(showAdded ? 3 : 2)} Check what is printed
          {inReview && !editing && <button type="button" className="secondary-btn" onClick={startEdit} style={{ marginLeft: 'auto', fontSize: 13, padding: '4px 12px', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Pencil size={12} /> Edit</button>}
        </h3>
        {editing ? (
          <div style={card}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
              {isHire && dateBox('Start Date', 'start_date')}
              {isHire && dateBox('Offer Expires', 'offer_expires')}
              {field('Legal First Name', 'first_name')}
              {field('Legal Last Name', 'last_name')}
              {field('Preferred Name', 'preferred_name')}
              {!isOffer && isHire && dateBox('Date of Birth', 'dob')}
              {!isOffer && isHire && (
                <div><label style={lbl} htmlFor="rv-gender">Gender</label>
                  <select id="rv-gender" className="form-input" style={{ width: '100%' }} value={form.gender || ''} onChange={e => set('gender', e.target.value)}>
                    <option value="">Choose...</option>
                    {GENDERS.map(g => <option key={g} value={g}>{g}</option>)}
                  </select></div>
              )}
              {phoneBox('Phone', 'phone')}
              <div style={{ gridColumn: '1 / -1' }}>{field('Current Address', 'address')}</div>
              {!isOffer && <div style={{ gridColumn: '1 / -1' }}>{field('Permanent Address', 'permanent_address')}</div>}
              {!isOffer && field('Emergency Contact', 'emergency_name')}
              {!isOffer && field('Relationship', 'emergency_relationship')}
              {!isOffer && phoneBox('Emergency Phone', 'emergency_phone')}
              {field('Work Starts At', 'work_start', { type: 'time' })}
              {field('Work Ends At', 'work_end', { type: 'time' })}
              <div style={{ gridColumn: '1 / -1' }}><label style={lbl}>Work Days</label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {DAY_LABELS.map(([k, l]) => {
                    const on = (form.work_days || []).includes(k);
                    return <button key={k} type="button" aria-pressed={on} onClick={() => set('work_days', on ? form.work_days.filter(x => x !== k) : [...(form.work_days || []), k])}
                      style={{ padding: '5px 12px', borderRadius: 999, border: '1px solid var(--line)', fontSize: 13, cursor: 'pointer', fontFamily: 'Inter,sans-serif',
                        background: on ? 'var(--pine)' : 'var(--card)', color: on ? '#fff' : 'var(--ink)' }}>{l}</button>;
                  })}
                </div></div>
              <div style={{ gridColumn: '1 / -1' }}>{field('Or Describe The Timings', 'timings_text', { placeholder: 'e.g. Rotating shifts, 40 hours a week' })}</div>
              {/* The amount too, not only its words (12/28/2026): a pay corrected in words alone printed the new pay and recorded the old one. */}
              {isHire && data.pay !== undefined && field('Pay', 'pay_base', { type: 'number', min: '0', step: '0.01', placeholder: '0.00' })}
              {isHire && data.pay !== undefined && (
                <div><label style={lbl} htmlFor="rv-pay_basis">Paid</label>
                  <select id="rv-pay_basis" className="form-input" style={{ width: '100%' }} value={form.pay_basis} onChange={e => set('pay_basis', e.target.value)}>
                    <option value="salary">{o.employmentType === 'contractor' ? 'Fixed Fee' : 'Salary'}</option><option value="hourly">Hourly</option>
                  </select></div>
              )}
              {isHire && data.pay !== undefined && form.pay_basis === 'salary' && (
                <div><label style={lbl} htmlFor="rv-pay_frequency">Every</label>
                  <select id="rv-pay_frequency" className="form-input" style={{ width: '100%' }} value={form.pay_frequency} onChange={e => set('pay_frequency', e.target.value)}>
                    {payFrequencyOptions(form.pay_frequency).map(([v2, l]) => <option key={v2} value={v2}>{l}</option>)}
                  </select></div>
              )}
              {data.pay !== undefined && <div style={{ gridColumn: '1 / -1' }}>{field('Pay As Written (Optional)', 'pay_text', { placeholder: isHire ? 'Leave blank to print the pay above' : 'Leave blank to print the pay entered on the offer' })}</div>}
              {(data.answers || []).length > 0 && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <DetailsFormFields form={data.answers} values={form.answers} onChange={answers => set('answers', answers)}
                    className="form-input" labelStyle={lbl} gridMin={200} idPrefix="rv" />
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button className="secondary-btn" onClick={() => setEditing(false)} disabled={!!busy}>Cancel</button>
              <button className="primary-btn" onClick={saveEdit} disabled={!!busy} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {busy === 'save' ? <Spinner size={13} /> : <CheckCircle size={13} />} Save And Regenerate
              </button>
            </div>
          </div>
        ) : (
          <div style={{ ...card, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '4px 28px' }}>
            <div>
              {isHire && <Row k="Role" v={o.jobTitle && `${o.jobTitle}${o.department ? ` - ${o.department}` : ''}`} />}
              {isHire && <Row k="Start Date" v={printed(o.startDate)} />}
              {isHire && <Row k="Offer Expires" v={printed(o.offerExpires)} />}
              {isHire && <Row k={<span title={REPORTS_TO} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>Manager <Info size={12} aria-label={REPORTS_TO} style={{ cursor: 'help' }} /></span>} v={o.managerName} />}
              {isHire && o.backupManagerName && <Row k="Backup Manager" v={o.backupManagerName} />}
              {ev.kind === 'promotion' && <Row k="New Role" v={o.jobTitle} />}
              {ev.kind === 'promotion' && <Row k="Effective" v={printed(o.effectiveDate)} />}
              {ev.kind === 'separation' && <Row k="Last Day" v={printed(o.lastDay)} />}
              <Row k="Pay" v={data.pay !== undefined ? data.payText : <Locked />} />
              {isHire && o.workLocation && <Row k="Work Location" v={o.workLocation} />}
              <Row k="Timings" v={o.schedule || (o.workStart && o.workEnd ? `${formatHHMM(o.workStart)} - ${formatHHMM(o.workEnd)}` : '')} />
              {isHire && (o.jdFile || o.jdName) && <Row k="Job Description" v={<>
                {o.jdFile ? (
                  <button type="button" onClick={() => setPreview({ documentId: 'jd-file', title: `Job Description - ${o.jdFile}`, load: () => api.offerJdFilePdf(eventId) })}
                    style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 13, color: 'hsl(var(--color-blue))', textDecoration: 'underline', fontFamily: 'Inter,sans-serif', textAlign: 'left' }}>
                    {o.jdFile}
                  </button>
                ) : o.jdName}
                {o.jdInOffer && <div style={{ fontSize: 12, color: 'var(--muted)' }}>After the offer letter.</div>}
              </>} />}
              {o.employeeCode && <Row k="Employee Number" v={o.employeeCode} />}
            </div>
            {(isHire || Object.keys(d).length > 0) && (
              <div>
                <Row k="Legal Name" v={[d.first_name, d.last_name].filter(Boolean).join(' ')} />
                {d.preferred_name && <Row k="Preferred Name" v={d.preferred_name} />}
                {d.dob && <Row k="Date of Birth" v={formatDate(d.dob)} />}
                {d.gender && <Row k="Gender" v={d.gender} />}
                <Row k="Phone" v={formatPhone(d.phone)} />
                <Row k="Address" v={d.address} />
                {d.permanent_address && <Row k="Permanent Address" v={d.permanent_address} />}
                {!isOffer && <Row k="Emergency Contact" v={d.emergency_name && `${d.emergency_name}${d.emergency_relationship ? ` (${d.emergency_relationship})` : ''}${d.emergency_phone ? ` - ${formatPhone(d.emergency_phone)}` : ''}`} />}
                {(data.answers || []).map((a, i) => a.type === 'heading'
                  ? <div key={`h-${i}`} style={{ fontSize: 13, fontWeight: 800, marginTop: 8 }}>{a.label}</div>
                  : <Row key={a.key} k={a.label} v={a.locked ? <Locked /> : a.value} />)}
              </div>
            )}
          </div>
        )}

        {/* 3. Who signs, then confirm. */}
        <h3 style={h3}>{num(showAdded ? 4 : 3)} Confirm and send</h3>
        <div style={card}>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 6 }}>Signing order</div>
          {(data.recipients || []).map(r => (
            <div key={`${r.order}-${r.email}`} style={{ fontSize: 13, padding: '4px 0', display: 'flex', gap: 10 }}>
              <span style={{ width: 20, color: 'var(--muted)', fontWeight: 700 }}>{r.order}</span>
              <span style={{ flex: 1 }}>{r.name} <span style={{ color: 'var(--muted)' }}>- {r.isSubject ? 'the person, no login needed' : r.roleLabel} - {r.action === 'copy' ? `gets a copy after ${first} signs` : r.actionLabel}</span>
                {r.isSubject && r.email && <span style={{ display: 'block', color: 'var(--muted)', overflowWrap: 'anywhere' }}>Goes to {r.email}</span>}</span>
            </div>
          ))}
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 8 }}>
            {data.sendsAs
              ? <>Checked and sent by <b style={{ color: 'var(--ink)' }}>{data.sendsAs.name}</b>, who {data.sendsAs.roleLabel}.</>
              : <>Checked and sent by {v.name ? <b style={{ color: 'var(--ink)' }}>{v.name}</b> : 'nobody yet'} ({v.roleLabel || 'HR'}).</>}
          </div>
        </div>

        {(data.signOnce || []).length > 0 && (
          <div style={{ ...card, marginTop: 10 }}>
            <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 4 }}>Company Signature</div>
            {data.signOnce.map(s => (
              <div key={s.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', fontSize: 13, flexWrap: 'wrap' }}>
                <PenTool size={14} style={{ color: s.signed ? 'hsl(var(--color-green))' : 'hsl(var(--color-orange))' }} />
                <span style={{ flex: 1, minWidth: 200 }}>
                  {s.signed ? `${s.name} (${s.roleLabel}) signed this packet once on ${formatDate(s.adoptedAt)} - it goes on by itself.`
                    : `${s.name} (${s.roleLabel}) signs this one after ${first === 'them' ? 'the person' : first} - nothing waits on it. Sign Once saves their signature for every packet after this.`}
                </span>
                {!s.signed && s.isMe && (
                  <button type="button" className="primary-btn" onClick={() => setSigning(s)} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <PenTool size={12} /> Sign Once
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {(data.problems || []).map(p => <Problem key={p}>{p}</Problem>)}
        {(data.warnings || []).map(w => <Problem key={w}>{w}</Problem>)}
        {leftOver.map(l => <Problem key={l.title}>"{l.title}" still has unfilled details: {l.details.join(', ')}.</Problem>)}

        {inReview && data.isVerifier && (
          <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', fontSize: 13 }}>
              <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} style={{ marginTop: 3, width: 16, height: 16, accentColor: 'var(--pine)' }} />
              I checked every document - the names, dates, pay and wording are right.
            </label>
            {leftOver.length > 0 && (
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', fontSize: 13 }}>
                <input type="checkbox" checked={anyLeft} onChange={e => setAnyLeft(e.target.checked)} style={{ marginTop: 3, width: 16, height: 16, accentColor: 'var(--pine)' }} />
                <span>Reviewed - send it with the unfilled details <span style={{ color: 'var(--muted)' }}>- {first} fills {leftOver.flatMap(l => l.details).join(', ')} while signing.</span></span>
              </label>
            )}
            <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', fontSize: 13 }}>
              <input type="checkbox" checked={inPerson} onChange={e => setInPerson(e.target.checked)} style={{ marginTop: 3, width: 16, height: 16, accentColor: 'var(--pine)' }} />
              <span>Sign in person, not electronically <span style={{ color: 'var(--muted)' }}>(optional) - print it, have {first} sign it face to face, then upload the signed copy.</span></span>
            </label>
          </div>
        )}
      </div>
      <div style={{ padding: '14px 28px', borderTop: '1px solid var(--line)', display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'flex-end', flexShrink: 0, flexWrap: 'wrap' }}>
        {inReview && !data.isVerifier && (
          <span style={{ fontSize: 13, color: 'var(--muted)', marginRight: 'auto' }}>Waiting For {v.name || 'the verifier'} ({v.roleLabel || 'HR'}) To Verify</span>
        )}
        {['intake', 'review'].includes(ev.status) && (
          <HoldButton label="Void" doneLabel="Voided" icon={Ban} holdMs={HOLD_RECORD_MS} onConfirm={voidIt}
            onDone={() => { onChanged?.(); onClose(); }} disabled={!!busy && busy !== 'void'}
            fallbackMessage="Void this packet? Nothing was sent, and it can no longer be sent." />
        )}
        <button className="secondary-btn" onClick={onClose} disabled={busy === 'send'}>Close</button>
        {inReview && data.isVerifier && (
          <button className="primary-btn" onClick={send} disabled={!!busy || !data.canVerify || !checked || !!editing || (leftOver.length > 0 && !anyLeft)}
            title={!data.canVerify ? 'Fix the problems listed first' : !checked ? 'Tick that you checked every document first'
              : leftOver.length > 0 && !anyLeft ? `Tick that ${first} fills the unfilled details, or click Edit to fill them` : ''}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {busy === 'send' ? <Spinner size={13} /> : inPerson ? <Printer size={13} /> : <Send size={13} />} {inPerson ? 'Print And Send' : 'Verify And Send'}
          </button>
        )}
      </div>
      {preview && <DocPreview eventId={eventId} doc={preview} onClose={() => setPreview(null)} toastErr={toastErr} />}
      {adding && (
        <AddDocumentsSheet chosen={added.map(x => x.id)} firstName={first === 'them' ? '' : first} packetName={o.packetName} goesWith={withLetter ? main : ''}
          inOffer={(data.documents || []).map(x => x.templateId).filter(Boolean)} inPacket={o.packetDocIds || []}
          toastErr={toastErr} onClose={() => setAdding(false)}
          onDone={(ids) => saveAdded(ids, !ids.length ? 'No additional documents.'
            : `Added for ${first} - ${ids.length === 1 ? 'it goes' : 'they go'} out with the ${withLetter ? main : 'hiring packet'}.`)} />
      )}
      {rewording && (
        <OwnWordingBuilder eventId={eventId} doc={rewording} firstName={first === 'them' ? '' : first} toastOk={toastOk} toastErr={toastErr}
          onClose={() => setRewording(null)}
          onSaved={(review) => { setRewording(null); setData(review); setChecked(false); }} />
      )}
      {signing && (
        <SignOnceModal packetId={data.packetId} entityId={data.entityId} step={signing} packetName={data.packetName}
          companyName={data.companyName} toastErr={toastErr} onClose={() => setSigning(null)}
          onDone={() => { setSigning(null); toastOk?.('Signed once - your signature now goes on this packet automatically.'); load(); }} />
      )}
    </Shell>
  );
}

function Shell({ title, sub, status, onClose, children }) {
  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()} style={{ zIndex: 4100 }}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', fontFamily: 'Inter,sans-serif' }}>
        <div style={{ padding: '18px 28px 14px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'flex-start', gap: 10, flexShrink: 0 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 800, fontSize: 18, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              {title} {status && <Chip tone="orange">{status}</Chip>}
            </div>
            {sub && <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>{sub}</div>}
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}
