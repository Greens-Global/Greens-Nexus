import { useEffect, useState } from 'react';
import { Eye, X, AlertTriangle, ClipboardList, FileText } from 'lucide-react';
import { api } from '../api';
import { Spinner } from './AsyncState';
import PublicIntake, { sectionsOf } from '../views/PublicIntake';
import { formKey } from '../lib/packetFlow';
import AnswerType from './AnswerType';

// What The New Hire Will Be Asked (Pranshu, Oct 23: "I don't know how that
// intake form is going to be in the hiring packet"). One place that lists,
// live, the hire's whole form for this packet as the editor has it now: the
// details every form asks, every field a document marks The New Hire (Intake
// Form) with the documents that print it, then the packet's own extra fields
// (the editable list, passed as children). Plus what HR answers at the offer.
// The list is the server's (POST /hr/packets/intake-preview, the intake
// page's own FormView), never a second rule in the browser.

const card = { border: '1px solid var(--line)', borderRadius: 12, padding: '12px 14px', background: 'var(--card)', marginTop: 18 };
const sub = { fontSize: 12, fontWeight: 800, letterSpacing: '0.04em', textTransform: 'uppercase', color: 'var(--muted)', margin: '14px 0 6px' };
const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13, padding: '5px 0', borderBottom: '1px solid var(--line)' };
const chip = { padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap', background: 'var(--mist)', color: 'var(--muted)' };
const docNote = (docs) => <span style={{ fontSize: 12, color: 'var(--muted)' }}><FileText size={11} style={{ verticalAlign: -1 }} /> {docs.join(', ')}</span>;

// Who fills each variable, per packet (Pranshu, 11/03/2026): the rows the
// server sends (`fields`) say who fills each one now; a choice HR makes here
// is kept in the editor (`fieldSources`) and saved with the packet. Built-ins,
// the always-asked details and pay are shown, never changed here.
// One tick per field (Pranshu, later 11/03/2026): Intake Form ticked = asked on
// the intake form; not ticked = the new hire fills it in the document while
// signing (a Nexus Sign box). HR is never asked a hiring packet's fields at the
// offer - only pay. Same For Everyone = one value printed for every hire.
const LOCKED = { standard: 'The New Hire - Always Asked', nexus: 'Nexus Fills It', pay: 'HR At The Offer (Pay & Benefits)', form: 'The New Hire - Also Ask, Below' };

// Everything asked is required unless HR unticks it, but a bank account may
// follow later (Neil, 12/23/2026).
const OFTEN_EMPTY = /bank|account|ifsc|routing|branch|upi|middle|line 2|apartment|optional|if applicable|if different/i;

function FieldRow({ r, choice, onChange, answer }) {
  const c = choice || { source: r.fill, value: r.value, required: r.required, sensitive: r.sensitive };
  const same = c.source === 'same';
  const intake = c.source === 'person';
  const box = (checked, label, title, toggle) => (
    <label title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
      <input type="checkbox" aria-label={`${r.label}: ${label}`} checked={checked} onChange={e => toggle(e.target.checked)}
        style={{ accentColor: 'var(--pine)' }} /> {label}
    </label>
  );
  return (
    <div style={{ ...row, alignItems: 'flex-start' }} data-testid={`field-${r.token}`}>
      <div style={{ flex: '1 1 180px', minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>{r.label}</div>
        {docNote(r.documents)}
      </div>
      <div style={{ flex: '1 1 260px', minWidth: 0, display: 'grid', gap: 6 }}>
        {r.editable ? (<>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            {box(intake, 'Intake Form', 'Ticked: asked on the intake form. Not ticked: they fill it in the document while signing.',
              on => onChange({ ...c, source: on ? 'person' : 'signing', ...(on ? { required: !OFTEN_EMPTY.test(r.label) } : {}) }))}
            {!same && box(!!c.required, 'Required', 'They cannot go on without it', on => onChange({ ...c, required: on }))}
            {!same && box(!!c.sensitive, 'Private', 'Only people with Pay & Benefits access see the answer', on => onChange({ ...c, sensitive: on }))}
            {box(same, 'Same For Everyone', 'One value printed for every hire - nobody types it',
              on => onChange({ ...c, source: on ? 'same' : 'signing' }))}
          </div>
          {same ? (
            <input className="form-input" aria-label={`${r.label} for everyone`} value={c.value || ''} placeholder="The value every hire gets"
              onChange={e => onChange({ ...c, value: e.target.value })} style={{ fontSize: 13 }} />
          ) : (
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>
              {intake && answer ? <span style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0 8px' }}>Asked on the intake form as {answer}</span> : intake ? 'Asked on the intake form.' : 'They fill it in the document while signing.'}
            </span>
          )}
        </>) : <span style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>{LOCKED[r.fill] || r.fill}</span>}
      </div>
    </div>
  );
}

const payload = (docIds, extraDocs, detailsForm, companyId, roleIds, fieldSources, place, order) => ({
  doc_template_ids: docIds,
  // The packet's place: a role document kept for another place is not this packet's.
  country: place?.country || '', region: place?.region || '',
  entity_id: companyId || '',
  role_ids: roleIds || [],
  extra_docs: (extraDocs || []).map(r => ({ templateIds: r.templateIds || [] })),
  // A field still being typed (no label yet) is left out rather than refused.
  details_form: (detailsForm || []).filter(f => String(f.label || '').trim())
    .map(({ key, label, type, required, sensitive, last4, options, help }) => ({
      key: key || '', label, type, required: !!required, sensitive: !!sensitive, last4: !!last4, options: options || [], help: help || '' })),
  field_sources: fieldSources || {},
  intake_order: order || [],
});

export default function PacketIntakePanel({ docIds, extraDocs, detailsForm, companyId, roleIds, companyName, fieldSources = {}, onFieldSources, onOwnField, order = [], onOrder, place, children }) {
  const [data, setData] = useState(null);
  const [problem, setProblem] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const key = JSON.stringify(payload(docIds, extraDocs, detailsForm, companyId, roleIds, fieldSources, place, order));

  useEffect(() => {
    let live = true;
    // Typing a label re-asks after a pause, not on every key.
    const t = setTimeout(() => {
      api.packetIntakePreview(JSON.parse(key))
        .then(d => { if (live) { setData(d); setProblem(''); } })
        .catch(e => { if (live) setProblem(e?.message || 'Could not work out the intake form.'); });
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [key]);

  const fields = data?.fields || [];
  // The Answer Type as the editor has it now: shown at once, before the server
  // has it, and while the choices are still being typed.
  const ownField = (k) => (detailsForm || []).find(f => f.type !== 'heading' && (f.key || formKey(f.label)) === k);
  const form = (data?.form || []).map(f => {
    const { type, options } = ownField(f.key) || fieldSources[f.key] || {};
    return type ? { ...f, type, options: options || [] } : f;
  });
  const asked = form.filter(f => f.type !== 'heading');
  const atSigning = fields.filter(r => r.editable && r.fill === 'signing').length;
  const setChoice = (token, c) => {
    const next = { ...fieldSources };
    if (c) next[token] = c; else delete next[token];
    onFieldSources?.(next);
  };
  const setAnswer = (k, patch) => {
    if (ownField(k)) { onOwnField(k, patch); return; }
    const r = fields.find(x => x.token === k);
    setChoice(k, { ...(fieldSources[k] || { source: r.fill, required: r.required, sensitive: r.sensitive }), ...patch });
  };
  // Null for a question whose answer Nexus fixes: the details every form asks.
  const answerType = (k, selectStyle) => {
    const f = form.find(x => x.key && x.key === k);
    return f && (ownField(k) ? onOwnField : onFieldSources) ? (
      <AnswerType name={f.label} type={f.type} options={f.options} onChange={patch => setAnswer(k, patch)} selectStyle={selectStyle} />
    ) : null;
  };
  const page = data && {
    state: 'open', company: companyName || '', role: '', expiresOn: '', prefill: {}, afterOffer: true,
    fields: data.standard, form, sections: data.sections,
  };
  const standard = new Map((data?.standard || []).map(f => [f.key, f]));
  // Shown at once; the server lays the form out again from the same order.
  const arrange = (sections) => { setData(d => ({ ...d, sections })); onOrder(sections); };

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <ClipboardList size={16} style={{ color: 'var(--pine)' }} />
        <div style={{ flex: '1 1 220px', fontSize: 14, fontWeight: 800, color: 'var(--ink)' }}>What The New Hire Will Be Asked</div>
        <button type="button" className="secondary-btn" disabled={!page} onClick={() => setPreviewOpen(true)}
          style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <Eye size={13} /> Preview Intake Form
        </button>
      </div>
      <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4, lineHeight: 1.55 }}>
        One form, on their phone, no login. Each question is asked once, however many documents print it, and what they answer fills itself into every document.
      </div>
      {data && (
        <div style={{ fontSize: 13, marginTop: 8, lineHeight: 1.55 }} data-testid="intake-summary">
          The new hire answers <b>{(data.standard || []).length + asked.length}</b> questions on the intake form
          {asked.some(f => f.sensitive) ? ` (${asked.filter(f => f.sensitive).length} private)` : ''}
          {' '}and fills <b>{atSigning}</b> in the documents while signing.
          {(data.hrAtOffer || []).length > 0 && <> HR enters <b>{data.hrAtOffer.length}</b> pay {data.hrAtOffer.length === 1 ? 'field' : 'fields'} at the offer.</>}
        </div>
      )}
      {problem && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', color: 'hsl(var(--color-orange))', fontSize: 13, marginTop: 8 }}>
          <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} /><span>{problem}</span>
        </div>
      )}
      {!data && !problem && <div style={{ padding: 10 }}><Spinner size={14} /></div>}

      {data && (<>
        <div style={sub}>Always Asked</div>
        {sectionsOf(page).map(({ title, keys }) => [title, keys.filter(k => standard.has(k))]).filter(([, keys]) => keys.length).map(([title, keys]) => (
          <div key={title} style={row}>
            <b style={{ minWidth: 140 }}>{title}</b>
            <span style={{ color: 'var(--muted)' }}>
              {keys.map(k => `${standard.get(k).label}${standard.get(k).required ? '' : ' (optional)'}`).join(', ')}
            </span>
          </div>
        ))}

        <div style={sub}>Every Field In These Documents</div>
        <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.55 }}>
          Tick Intake Form to ask it on the intake form; leave it unticked and the new hire fills it in the document while signing. The templates are not changed - another packet can choose differently.
        </div>
        {fields.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 6 }}>Add documents to see the fields they print.</div>
        ) : fields.map(r => (
          <FieldRow key={r.token} r={r} choice={fieldSources[r.token]} onChange={c => setChoice(r.token, c)} answer={answerType(r.token, { width: 170 })} />
        ))}

        <div style={sub}>Each Role&apos;s Own Documents</div>
        {(data.roles || []).length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>
            {roleIds?.length ? 'This role has no hiring documents of its own.'
              : `None of ${companyName || 'this company'}'s roles has hiring documents of its own yet. When one does, its documents and their questions are added here for hires in that role.`}
          </div>
        ) : (<>
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>Added to this packet for a hire in that role - their questions are asked too.</div>
          {data.roles.map(r => (
            <div key={r.id} style={row} data-testid={`role-${r.id}`}>
              <b style={{ minWidth: 140 }}>{r.name}</b>
              {docNote(r.documents)}
              {r.replaces?.length > 0 && <span style={chip}>Replaces {r.replaces.join(', ')}</span>}
              <span style={{ color: 'var(--muted)' }}>{r.asks?.length ? `Also asks: ${r.asks.join(', ')}` : 'No extra questions'}</span>
            </div>
          ))}
        </>)}
      </>)}

      <div style={sub}>Also Ask (Saved To Their Record, Not Printed In A Document)</div>
      <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.55 }}>
        Anything else HR needs from them - an ID, a bank account. Each field is also a {'{{variable}}'} a template could print later.
      </div>
      {children}

      {data?.hrAtOffer?.length > 0 && (<>
        <div style={sub}>Pay, Entered At The Offer By HR</div>
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>Entered on the Make An Offer form with Pay & Benefits access - never typed by the new hire.</div>
        {data.hrAtOffer.map(q => (
          <div key={q.token} style={row}>
            <span style={{ fontWeight: 600 }}>{q.label}{q.required ? '' : ' (optional)'}</span>
            {q.pay && <span style={chip}>Pay</span>}
            {docNote(q.documents)}
          </div>
        ))}
      </>)}

      {previewOpen && page && (
        <div onClick={e => e.target === e.currentTarget && setPreviewOpen(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 1400, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div className="nx-popup" role="dialog" aria-label="Intake form preview"
            style={{ background: 'var(--card)', borderRadius: 16, display: 'flex', flexDirection: 'column', boxShadow: 'var(--shadow-lg)', fontFamily: 'Inter,sans-serif' }}>
            <div style={{ padding: '12px 18px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                <div style={{ fontWeight: 800, fontSize: 14 }}>Intake Form - Preview</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {onOrder ? 'Drag a question to where it should go, or use its up and down buttons. Under a question, pick how it is answered. The new hire sees this once you click Save Packet.'
                    : 'Exactly what the new hire sees on their link. Nothing here is sent.'}
                </div>
              </div>
              {onOrder && order.length > 0 && <button type="button" className="secondary-btn" onClick={() => onOrder([])} style={{ fontSize: 13, flexShrink: 0 }}>Use The Usual Order</button>}
              <button type="button" onClick={() => setPreviewOpen(false)} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
            </div>
            <div className="nx-fill" style={{ overflowY: 'auto', display: 'block' }}>
              <PublicIntake preview={page} onArrange={onOrder ? arrange : undefined} answerType={answerType} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
