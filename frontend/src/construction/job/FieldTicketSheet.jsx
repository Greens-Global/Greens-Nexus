// A Field Ticket - extra work signed on site (Neil, 11/03/2026, plan phase 3).
// Time and material, quantities only: what was done (typed or said - the
// browser's own dictation, no AI), labor hours (from today's Time Clock
// punches at the jobsite if the person wants - hours only), materials, photos,
// and the customer's or owner's signature drawn on this phone with Nexus Sign's
// own signature pad (components/ESign.jsx SignaturePad - never a second
// engine). Nobody prices anything here: a job manager makes the change order
// from it. With no signal the whole ticket - photos and signature - waits on
// the phone and the outbox sends it once (constructionOffline.sendFieldTicket).
//
// 01/01/2027: what is written, photographed and signed is kept on the phone as
// it goes (lib/fieldDraft.js, the photos in the phone's blob store) until the
// ticket is sent or thrown away - a phone that closed the app used to take a
// customer's signature with it. An unsent one is offered back, like a form's.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Camera, PenTool, Plus, Trash2, X, Clock } from 'lucide-react';
import { DateField, Modal } from '../../tasks/components';
import { api } from '../../api';
import DictateButton from '../../components/DictateButton';
import SyncState from '../../components/offline/SyncState';
import { isOffline, putBlob, getBlob, deleteBlob, deleteBlobsFor } from '../../lib/offline/store';
import { getEntry } from '../../lib/offline/outbox';
import { formatDateTime } from '../../lib/datetime';
import { loadFieldDraft, saveFieldDraft, clearFieldDraft } from '../lib/fieldDraft';
import { clientId } from '../lib/job';
import { validate, filesFromPaste } from '../lib/upload';
import { useIsMobile } from '../../lib/useIsMobile';
import { sendFieldTicket } from '../constructionOffline';
import { formatHoursWords } from '../../lib/hoursText';
import LoadingButton from '../../ui/LoadingButton';

const SignaturePad = lazy(() => import('../../components/ESign').then((m) => ({ default: m.SignaturePad })));

function dataUrlFile(dataUrl, name) {
  try {
    const [head, b64] = String(dataUrl || '').split(',');
    const mime = (/data:([^;]+)/.exec(head) || [])[1] || 'image/png';
    const bin = atob(b64 || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: mime });
  } catch { return null; }
}

// One preview address per picture, not one per keystroke.
const previews = new WeakMap();
const previewOf = (f) => { if (!previews.has(f)) previews.set(f, URL.createObjectURL(f)); return previews.get(f); };

const row = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 };

export default function FieldTicketSheet({ project, today, onClose, onSent }) {
  const [id, setId] = useState(() => clientId('ft'));
  const [description, setDescription] = useState('');
  const [workDate, setWorkDate] = useState(today || project.today || '');
  const [labor, setLabor] = useState([]);             // [{email, name, hours}]
  const [fromPunches, setFromPunches] = useState(false);
  const [materials, setMaterials] = useState([{ description: '', quantity: '', unit: '' }]);
  const [photos, setPhotos] = useState([]);           // File[]
  // Round Three (11/11/2026): who signs starts as the job's client contact - change it on site if someone else signs.
  const [customer, setCustomer] = useState(project?.clientContactName || '');
  const [email, setEmail] = useState(project?.clientContactEmail || '');
  const [signature, setSignature] = useState(null);   // { file, preview, name }
  const [padOpen, setPadOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [queued, setQueued] = useState('');
  // The unsent ticket this phone kept for the job, offered back: until it is
  // taken up or thrown away nothing is kept over it.
  const [offer, setOffer] = useState(() => loadFieldDraft('ticket', project.id));
  const keptRef = useRef(new Map());                  // File -> its copy in the phone's blob store
  const [keptCount, setKeptCount] = useState(0);
  const overRef = useRef(false);                      // sent or thrown away: nothing is kept after that
  const descRef = useRef(null);
  const camRef = useRef(null);
  const libRef = useRef(null);

  const usePunches = async () => {
    setError('');
    if (isOffline()) { setError('The Time Clock hours need signal - type the hours instead.'); return; }
    try {
      const got = await api.getFieldTicketLabor(project.id, workDate);
      setLabor(got.lines || []);
      setFromPunches(true);
      if (!(got.lines || []).length) setError('No Time Clock hours at this jobsite on that day yet.');
    } catch (e) { setError(e.message || 'Could not read the hours.'); }
  };
  // A copy on the phone at once; where this browser cannot (private browsing,
  // a full phone) the ticket on screen works as it always did.
  const keepFile = (file) => putBlob(file, { ref: `draft:${id}`, name: file.name })
    .then((b) => { keptRef.current.set(file, b); setKeptCount((n) => n + 1); }).catch(() => {});
  const dropFile = (file) => { const b = keptRef.current.get(file); if (b) { keptRef.current.delete(file); deleteBlob(b); } };
  const addPhotos = (files) => {
    const ok = [];
    for (const f of Array.from(files || [])) { const why = validate(f); if (why) setError(why); else ok.push(f); }
    setPhotos((p) => [...p, ...ok]);
    ok.forEach(keepFile);
  };
  const isMobile = useIsMobile();
  // Ctrl+V adds a pasted picture while the sheet is open; a text field keeps its own paste.
  const addRef = useRef(addPhotos);
  useEffect(() => { addRef.current = addPhotos; });
  useEffect(() => {
    const onPaste = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const files = filesFromPaste(e);
      if (files.length) { e.preventDefault(); addRef.current(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);
  const adopt = ({ data, typedName: name }) => {
    setPadOpen(false);
    const file = dataUrlFile(data, `signature-${Date.now()}.png`);
    if (!file) { setError('The signature could not be saved - sign again.'); return; }
    if (signature) dropFile(signature.file);
    setSignature({ file, preview: data, name: name || customer });
    keepFile(file);
    if (!customer && name) setCustomer(name);
  };
  const totalHours = labor.reduce((n, l) => n + (Number(l.hours) || 0), 0);

  // One already on its way (the app closed right after Send) is not offered again.
  const offeredId = offer?.id;
  useEffect(() => {
    if (!offeredId) return undefined;
    let live = true;
    Promise.resolve().then(() => getEntry(offeredId)).then((e) => { if (live && e) { clearFieldDraft('ticket', project.id); setOffer(null); } }).catch(() => {});
    return () => { live = false; };
  }, [offeredId, project.id]);
  const forget = (ticketId) => { clearFieldDraft('ticket', project.id); deleteBlobsFor(`draft:${ticketId}`); };
  const takeUp = async () => {
    const d = offer;
    setOffer(null);
    setId(d.id);
    setDescription(d.description || ''); setWorkDate(d.workDate || workDate); setLabor(d.labor || []); setFromPunches(!!d.fromPunches);
    setMaterials(d.materials?.length ? d.materials : materials); setCustomer(d.customer || ''); setEmail(d.email || '');
    const back = async (b) => { const f = b ? await getBlob(b) : null; if (f) keptRef.current.set(f, b); return f; };
    const files = (await Promise.all((d.photos || []).map(back))).filter(Boolean);
    const sign = await back(d.signature?.blob);
    if (files.length) setPhotos((p) => [...files, ...p]);
    if (sign) setSignature({ file: sign, preview: previewOf(sign), name: d.signature.name || '' });
  };
  const canSend = description.trim() && signature && customer.trim() && !busy;

  // For the Send button: what it gets back runs once its check has been seen.
  const send = async () => {
    if (!canSend) return false;
    setBusy(true); setError('');
    const body = {
      description: description.trim(), work_date: workDate, labor_from_punches: fromPunches,
      labor: labor.map((l) => ({ ...l, hours: Number(l.hours) || 0 })),
      materials: materials.filter((m) => m.description.trim()).map((m) => ({ ...m, quantity: m.quantity === '' ? null : Number(m.quantity) })),
      customer_name: customer.trim(), customer_email: email.trim(), signed_name: signature.name || customer.trim(),
    };
    try {
      const out = await sendFieldTicket(project.id, id, body, photos, signature.file);
      overRef.current = true;
      if (offer) deleteBlobsFor(`draft:${id}`); else forget(id);   // an older unsent one still on offer stays
      if (out?.queued) { setQueued(out.queued.id); setBusy(false); return false; }
      return () => onSent?.(out?.result);
    } catch (e) { setError(e.message || 'Could not send the field ticket.'); setBusy(false); throw e; }
  };

  // The shared sheet (12/29/2026): Escape closes it, focus stays inside it, and
  // a ticket half written - its photos and the signature too, which no field
  // shows - is asked about before it is thrown away. Once it is saved on the
  // phone there is nothing left to lose.
  const dirty = !queued && !!(description.trim() || photos.length || signature || labor.length || materials.some((m) => m.description.trim()));
  useEffect(() => {
    if (offer || overRef.current) return;
    if (!dirty) { clearFieldDraft('ticket', project.id); return; }
    saveFieldDraft('ticket', project.id, { id, description, workDate, labor, fromPunches, materials, customer, email,
      photos: photos.map((f) => keptRef.current.get(f)).filter(Boolean),
      signature: signature ? { blob: keptRef.current.get(signature.file) || '', name: signature.name } : null });
  }, [offer, dirty, id, description, workDate, labor, fromPunches, materials, customer, email, photos, signature, keptCount, project.id]);
  // Closed by the person (the sheet has asked when there was something to lose).
  const close = () => { if (!offer && !overRef.current) { overRef.current = true; forget(id); } onClose(); };
  return (
    <Modal title="Field Ticket" onClose={close} width={720} isDirty={dirty} noguard={!!queued} saveText={null}
      footer={queued ? null : (
        <>
          <button type="button" className="secondary-btn" onClick={close} disabled={busy}>Cancel</button>
          <LoadingButton onClick={send} disabled={!canSend} busyLabel="Sending…" doneLabel="Sent"
            title={!description.trim() ? 'Say what was done' : !signature ? 'The customer signs first' : !customer.trim() ? 'Name the customer' : ''}>
            Send Field Ticket
          </LoadingButton>
        </>
      )}>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-secondary)', flexShrink: 0 }}>
          Extra work on {project.name}: what was done, the hours and materials, signed by the customer. A manager prices it later.
        </p>
{offer && !queued && (
          <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12, fontSize: 13, flexShrink: 0 }}>
            <span style={{ flex: '1 1 200px' }}>An unsent field ticket from {formatDateTime(offer.savedAt, '')} is on this phone{offer.signature ? ', signed' : ''}.</span>
            <button type="button" className="primary-btn" style={{ minHeight: 40 }} onClick={takeUp}>Continue It</button>
            <button type="button" className="secondary-btn" style={{ minHeight: 40 }} onClick={() => { forget(offer.id); setOffer(null); }}>Start a New One</button>
          </div>
        )}
        {error && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', flexShrink: 0, marginBottom: 8 }}>{error}</div>}
        {queued ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
            <b>Saved on This Phone</b>
            <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>The ticket, its photos and the signature are kept here and go out when there is signal.</span>
            <SyncState id={queued} />
            <div><button data-nx-keeps="" className="primary-btn" onClick={() => onSent?.(null)}>Done</button></div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flexShrink: 0 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label className="form-label cj-label" htmlFor="ft-desc" style={{ margin: 0 }}>What Was Done</label>
                <DictateButton target={descRef} title="Say What Was Done" />
              </div>
              <textarea id="ft-desc" ref={descRef} className="form-input" rows={3} value={description}
                onChange={(e) => setDescription(e.target.value)} placeholder="e.g. Moved the gas line 6 ft north at the owner's request" />
            </div>
            <div style={row}>
              <div>
                <span className="form-label cj-label" style={{ display: 'block' }}>Work Date</span>
                <DateField value={workDate} onChange={(v) => setWorkDate(v || '')} title="Work Date" />
              </div>
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <span className="form-label cj-label" style={{ margin: 0 }}>Labor {totalHours ? `(${formatHoursWords(totalHours, { compact: true })})` : ''}</span>
                <span style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }} onClick={usePunches}><Clock size={13} />Use Time Clock Hours</button>
                  <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }}
                    onClick={() => { setLabor((l) => [...l, { email: '', name: '', hours: '' }]); setFromPunches(false); }}><Plus size={13} />Add Line</button>
                </span>
              </div>
              {labor.map((l, i) => (
                <div key={i} style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                  <input className="form-input" aria-label="Who" value={l.name} placeholder="Who"
                    onChange={(e) => setLabor((x) => x.map((y, j) => (j === i ? { ...y, name: e.target.value } : y)))} style={{ flex: 2 }} />
                  <input className="form-input" aria-label="Hours" inputMode="decimal" type="number" min="0" step="0.25" value={l.hours} placeholder="Hours"
                    onChange={(e) => { setFromPunches(false); setLabor((x) => x.map((y, j) => (j === i ? { ...y, hours: e.target.value } : y))); }} style={{ flex: 1 }} />
                  <button type="button" className="secondary-btn" aria-label="Remove this line" style={{ padding: 8 }}
                    onClick={() => setLabor((x) => x.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
                </div>
              ))}
            </div>
            <div>
              <span className="form-label cj-label">Materials</span>
              {materials.map((m, i) => (
                <div key={i} style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                  <input className="form-input" aria-label="Material" value={m.description} placeholder="e.g. 3/4 in black pipe"
                    onChange={(e) => setMaterials((x) => x.map((y, j) => (j === i ? { ...y, description: e.target.value } : y)))} style={{ flex: 3 }} />
                  <input className="form-input" aria-label="Quantity" type="number" min="0" inputMode="decimal" value={m.quantity} placeholder="Qty"
                    onChange={(e) => setMaterials((x) => x.map((y, j) => (j === i ? { ...y, quantity: e.target.value } : y)))} style={{ flex: 1 }} />
                  <input className="form-input" aria-label="Unit" value={m.unit} placeholder="Unit"
                    onChange={(e) => setMaterials((x) => x.map((y, j) => (j === i ? { ...y, unit: e.target.value } : y)))} style={{ flex: 1 }} />
                </div>
              ))}
              <button type="button" className="secondary-btn" style={{ marginTop: 6, padding: '6px 10px', fontSize: 13 }}
                onClick={() => setMaterials((x) => [...x, { description: '', quantity: '', unit: '' }])}><Plus size={13} />Add Material</button>
            </div>
            <div>
              <span className="form-label cj-label">Photos</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                {photos.map((f, i) => (
                  <span key={i} style={{ position: 'relative' }}>
                    <img src={previewOf(f)} alt={`Photo ${i + 1}`} style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 6 }} />
                    <button type="button" aria-label="Remove this photo" onClick={() => { dropFile(f); setPhotos((x) => x.filter((_, j) => j !== i)); }}
                      style={{ position: 'absolute', top: -8, right: -8, width: isMobile ? 44 : 28, height: isMobile ? 44 : 28, display: 'grid', placeItems: 'center', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                      <span style={{ display: 'grid', placeItems: 'center', width: 22, height: 22, borderRadius: 11, background: 'rgba(0,0,0,.6)', color: '#fff' }}><X size={13} /></span></button>
                  </span>
                ))}
                <button type="button" className="secondary-btn" onClick={() => camRef.current?.click()}><Camera size={14} />{isMobile ? 'Take a Photo' : 'Add Photo'}</button>
                {isMobile && <button type="button" className="secondary-btn" onClick={() => libRef.current?.click()}>Pick From This Phone</button>}
                <input ref={libRef} type="file" accept="image/*" multiple hidden data-photo-library="" onChange={(e) => { addPhotos(e.target.files); e.target.value = ''; }} />
                <input ref={camRef} type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => { addPhotos(e.target.files); e.target.value = ''; }} />
              </div>
              {!isMobile && <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>Or press Ctrl+V to paste a picture.</div>}
            </div>
            <div style={row}>
              <label className="form-label cj-label" style={{ margin: 0 }}>Customer or Owner
                <input className="form-input" value={customer} onChange={(e) => setCustomer(e.target.value)} placeholder="Their name" />
              </label>
              <label className="form-label cj-label" style={{ margin: 0 }}>Their Email (optional)
                <input className="form-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="For the change order" />
              </label>
            </div>
            <div>
              <span className="form-label cj-label">Customer Signature</span>
              {signature && (
                <div style={{ padding: 8, border: '1px solid var(--border-color)', borderRadius: 10, background: '#fff', display: 'inline-block', marginBottom: 8 }}>
                  <img src={signature.preview} alt="Customer signature" style={{ height: 56, display: 'block', maxWidth: '100%' }} />
                </div>
              )}
              <div><button type="button" className="secondary-btn" onClick={() => setPadOpen(true)}><PenTool size={14} />{signature ? 'Sign Again' : 'Hand to Customer to Sign'}</button></div>
            </div>
          </div>
        )}
        {padOpen && (
          <Suspense fallback={null}>
            <SignaturePad name={customer} onAdopt={adopt} onClose={() => setPadOpen(false)} zIndex={4300} />
          </Suspense>
        )}
    </Modal>
  );
}
