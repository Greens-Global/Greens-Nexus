// The envelope panel's document (Neil, 12/01/2026). The panel said who and
// when and never showed the paper; this is the page itself with every field
// marked in its signer's color, signed or waiting, and one line under it that
// says where things stand. It reads GET /esign/requests/{id}/document: the
// SOURCE pages and where each box sits - never a value written in one. An
// authored template has no pages until it is sealed, so its frozen wording is
// drawn as a page with the fields marked in the line where they stand.
import { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { api } from '../../api';
import { LoadingState } from '../AsyncState';
import { Modal } from '../../tasks/components';
import { PdfDoc } from './PdfDoc';
import { rcolor } from './signerColors';

const FIELD_LABEL = {
  sign: 'Signature', initials: 'Initials', name: 'Name', date: 'Date', text: 'Text',
  check: 'Checkbox', dropdown: 'Dropdown', radio: 'Choice', upload: 'File',
};
const FIELD_RE = /\[\[(sign|initials|date|text|check):([a-z0-9_]+)(?::([^\]]*))?\]\]/g;
const labelOf = (f) => f.label || FIELD_LABEL[f.type] || 'Field';

const listNames = (names) => (names.length <= 1 ? names[0] || ''
  : names.length === 2 ? `${names[0]} and ${names[1]}`
  : `${names.length} people`);
const allWord = (n) => (n === 2 ? 'both' : 'all');

// "2 fields, both waiting on Jordan Avery" / "4 fields - 2 signed, 2 waiting
// on Dana Whitfield" / "2 fields, both signed". `live` is an envelope still
// out: one that was voided, declined or expired is waiting on nobody.
export function fieldSummary(fields, parties, live = true) {
  const n = fields.length;
  if (!n) return 'No fields on this document';
  const nameOf = new Map((parties || []).map(p => [p.id, p.name || p.email || 'a signer']));
  const open = fields.filter(f => f.state !== 'signed');
  const signed = n - open.length;
  const count = `${n} field${n === 1 ? '' : 's'}`;
  if (!open.length) return n === 1 ? `${count}, signed` : `${count}, ${allWord(n)} signed`;
  const who = listNames([...new Set(open.map(f => nameOf.get(f.partyId)).filter(Boolean))]);
  const rest = live && who ? `waiting on ${who}` : 'not signed';
  if (!signed) return n === 1 ? `${count}, ${rest}` : `${count}, ${allWord(n)} ${rest}`;
  return `${count} - ${signed} signed, ${open.length} ${rest}`;
}

// One field's mark on a page: the signer's color, the kind of field, and a
// check once that signer has signed. Never what was written.
function FieldMark({ f, color, who }) {
  const signed = f.state === 'signed';
  const say = `${labelOf(f)} - ${who || 'a signer'} - ${signed ? 'signed' : 'not signed yet'}`;
  return (
    <div title={say} aria-label={say} role="img" data-field-state={f.state}
      style={{ position: 'absolute', left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%`,
        border: `1.5px ${signed ? 'solid' : 'dashed'} ${color.solid}`, background: color.soft, borderRadius: 4, boxSizing: 'border-box',
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3, overflow: 'hidden', containerType: 'size' }}>
      {signed && <Check size={10} strokeWidth={3} style={{ color: color.solid, flexShrink: 0 }} />}
      <span style={{ fontSize: 'clamp(6px, 60cqh, 11px)', fontWeight: 700, color: color.solid, whiteSpace: 'nowrap', lineHeight: 1 }}>{labelOf(f)}</span>{/* type-ok: scales with the box it labels */}
    </div>
  );
}

// An authored template's wording as a page, each [[field]] a mark in its line.
function BodyPage({ body, fields, colorOf, nameOf }) {
  let at = 0;
  return (
    <div style={{ background: '#fff', color: '#111827', boxShadow: '0 2px 12px rgba(0,0,0,0.14)', borderRadius: 4, padding: '8% 9%', fontSize: 12, lineHeight: 1.6 }}>
      {body.map((para, pi) => {
        const parts = []; let last = 0;
        for (const m of String(para).matchAll(FIELD_RE)) {
          if (m.index > last) parts.push(String(para).slice(last, m.index));
          const f = fields[at++] || { type: m[1], state: 'waiting', partyId: '' };
          const c = colorOf(f.partyId); const signed = f.state === 'signed';
          parts.push(
            <span key={`${pi}-${m.index}`} title={`${labelOf(f)} - ${nameOf(f.partyId) || 'a signer'} - ${signed ? 'signed' : 'not signed yet'}`} data-field-state={f.state}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 3, padding: '0 6px', margin: '0 2px', border: `1.5px ${signed ? 'solid' : 'dashed'} ${c.solid}`, background: c.soft, color: c.solid, borderRadius: 4, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap' }}>
              {signed && <Check size={10} strokeWidth={3} />}{labelOf(f)}
            </span>);
          last = m.index + m[0].length;
        }
        if (last < String(para).length) parts.push(String(para).slice(last));
        return <p key={pi} style={{ margin: '0 0 10px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{parts}</p>;
      })}
    </div>
  );
}

function Pages({ data, colorOf, nameOf, maxWidth }) {
  const overlay = (doc) => (page) => (
    <div style={{ position: 'absolute', inset: 0, pointerEvents: 'auto' }}>
      {doc.fields.filter(f => f.page === page).map(f => <FieldMark key={f.id} f={f} color={colorOf(f.partyId)} who={nameOf(f.partyId)} />)}
    </div>
  );
  return (
    <div style={{ display: 'grid', gap: 22 }}>
      {data.source === 'template' && data.body.length > 0 && <BodyPage body={data.body} fields={data.bodyFields} colorOf={colorOf} nameOf={nameOf} />}
      {data.documents.map((doc, i) => (doc.url
        ? (
          <div key={i}>
            {data.documents.length > 1 && <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '0 0 8px' }}>{doc.name}</div>}
            <PdfDoc url={doc.url} labels={false} maxWidth={maxWidth} renderOverlay={overlay(doc)} />
          </div>
        )
        : <p key={i} style={{ fontSize: 13, color: 'var(--muted)', margin: 0 }}>{doc.name} could not be opened.</p>))}
    </div>
  );
}

// `parties`: the envelope's, in order - a signer's color is their place in it,
// exactly as the send wizard colored them. `live`: the envelope is still out.
export default function EnvelopeDocument({ requestId, parties = [], live = true, stamp = '', stacked = false }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [full, setFull] = useState(false);
  // `stamp` moves when a signer does (the panel reloads): the marks follow.
  useEffect(() => {
    let on = true;
    Promise.resolve().then(() => api.getSignRequestDocument(requestId))
      .then((d) => { if (on) { setData({ source: d?.source || '', documents: d?.documents || [], body: d?.body || [], bodyFields: d?.bodyFields || [] }); setError(''); } })
      .catch((e) => { if (on) setError(e?.message || 'The document could not be opened.'); });
    return () => { on = false; };
  }, [requestId, stamp]);

  const order = useMemo(() => new Map(parties.map((p, i) => [p.id, i])), [parties]);
  const names = useMemo(() => new Map(parties.map(p => [p.id, p.name || p.email || ''])), [parties]);
  const colorOf = (pid) => rcolor(order.get(pid) ?? 0);
  const nameOf = (pid) => names.get(pid) || '';

  if (error) return <p role="alert" style={{ fontSize: 13, color: 'var(--muted)', margin: 0 }}>{error}</p>;
  if (!data) return <LoadingState />;
  const fields = [...data.bodyFields, ...data.documents.flatMap(d => d.fields)];
  const nothing = !data.documents.length && !data.body.length;
  if (nothing) return <p style={{ fontSize: 13, color: 'var(--muted)', margin: 0 }}>The document for this envelope is not kept here.</p>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: stacked ? 'none' : 1 }}>
      <div className="nx-fill" data-envelope-pages
        style={{ flex: stacked ? 'none' : 1, minHeight: stacked ? 0 : 200, maxHeight: stacked ? 420 : undefined, overflowY: 'auto', background: 'var(--mist)', borderRadius: 8, padding: 14 }}>
        <Pages data={data} colorOf={colorOf} nameOf={nameOf} maxWidth={980} />
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginTop: 10 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 13, color: 'var(--muted)' }}>{fieldSummary(fields, parties, live)}</span>
        <button type="button" onClick={() => setFull(true)}
          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}>
          Open Full Size
        </button>
      </div>
      {full && (
        <Modal title="Document" onClose={() => setFull(false)} width="80vw" zIndex={1300}>
          <div className="nx-fill" style={{ flex: 1, minHeight: 0, overflowY: 'auto', background: 'var(--mist)', borderRadius: 8, padding: '24px 20px' }}>
            <Pages data={data} colorOf={colorOf} nameOf={nameOf} maxWidth={980} />
          </div>
        </Modal>
      )}
    </div>
  );
}
