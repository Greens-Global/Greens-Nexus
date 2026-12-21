// A role's own hiring paperwork (Neil, Oct 22): "the role gets filled into the
// hiring packet, not the hiring packet into the role". One packet per place
// (California employee, India contractor...) serves every role; the role adds
// what goes WITH its offer letter, in order, and the documents its hire signs
// with the packet - each added to that packet or taking the place of one.
//
// The layout (Pranshu, 12/06/2026, mock https://claude.ai/artifact/D4ZTAXr5HiZyQSWwDQtQqG):
// two ordered lists that read as sentences, no dropdown sitting in a row; the
// job description is ONE row of the offer (Change opens its sheet), and it can
// be taken off (Neil agreed, 12/06/2026). Every list change saves at once with
// a toast - Settings saves one way.
import { useEffect, useMemo, useState } from 'react';
import { ArrowUp, ArrowDown, Trash2, Plus } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { Modal } from '../tasks/components';
import { PdfPreview } from './DocumentSidePanel';
import TemplatePicker, { TemplateMeta, rowStyle, muted, smallBtn } from './roleDocs/TemplatePicker';
import JobDescriptionSheet, { jdSource } from './roleDocs/JobDescriptionSheet';
import { hiresIn } from '../lib/usStates';

const h2 = { margin: '22px 0 4px', fontSize: 15, fontWeight: 700, color: 'var(--ink)' };
const lead = { margin: '0 0 12px', fontSize: 13, lineHeight: 1.55, color: 'var(--muted)' };
const num = { width: 18, fontSize: 13, fontWeight: 600, color: 'var(--muted)', flexShrink: 0 };
const name = { fontSize: 13, fontWeight: 600, color: 'var(--ink)', wordBreak: 'break-word' };
const iconBtn = { width: 30, height: 30, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: 'none',
  borderRadius: 6, background: 'transparent', color: 'var(--ink)', cursor: 'pointer' };

// The role's offer documents as stored: [{kind: 'jd'} | {kind: 'doc', templateId, country, region}] - no jd row = taken off.
// country / region: who it is for, like a packet document ('' = every hire) - 12/21/2026.
const offerRows = (role) => (role.offer_docs || []).map((d) => (d.kind === 'jd' ? { kind: 'jd' }
  : { kind: 'doc', templateId: d.templateId || '', country: d.country || '', region: d.region || '' }));
// country / region: who the document is for ('' = every hire) - 12/08/2026.
const packetRows = (role) => (role.hiring_docs || []).map((d) => ({ templateId: d.templateId, replaces: d.replaces || '', country: d.country || '', region: d.region || '' }));
// What the server is sent: a list without the job description says so (`no_jd`).
const offerWire = (rows) => (rows.some((d) => d.kind === 'jd') ? rows : [{ kind: 'no_jd' }, ...rows]);

function Arrows({ i, count, label, onMove }) {
  return (
    <>
      <button type="button" style={{ ...iconBtn, opacity: i === 0 ? 0.3 : 1 }} disabled={i === 0} onClick={() => onMove(i, -1)}
        aria-label={`Move ${label} up`} title="Move up"><ArrowUp size={14} /></button>
      <button type="button" style={{ ...iconBtn, opacity: i === count - 1 ? 0.3 : 1 }} disabled={i === count - 1} onClick={() => onMove(i, 1)}
        aria-label={`Move ${label} down`} title="Move down"><ArrowDown size={14} /></button>
    </>
  );
}
const Remove = ({ label, onClick }) => (
  <button type="button" style={iconBtn} onClick={onClick} aria-label={`Remove ${label}`} title="Remove"><Trash2 size={14} /></button>
);

// Another role's paperwork worth copying: something on its offer or packet.
const hasPaperwork = (r) => offerRows(r).some((d) => d.kind === 'doc') || packetRows(r).length > 0;

export default function RoleHiringDocs({ role, roles = [], onSaved, toastOk, toastErr }) {
  const [offer, setOffer] = useState(() => offerRows(role));
  const [packet, setPacket] = useState(() => packetRows(role));
  const [templates, setTemplates] = useState(null);
  const [sheet, setSheet] = useState(null);     // 'jd' | 'offer' | { offerAt } | 'packet' | { packetAt } | { preview: {title, load} }
  useEffect(() => {
    api.getDocTemplates({ status: 'active' }).then((r) => setTemplates(Array.isArray(r) ? r : (r?.templates || []))).catch(() => setTemplates([]));
  }, []);
  const byId = useMemo(() => Object.fromEntries((templates || []).map((t) => [t.id, t])), [templates]);
  const tplName = (id) => byId[id]?.name || 'A template that is archived or gone';
  const saved = (r) => { onSaved?.(r); return r; };

  async function saveOffer(next, ok) {
    const before = offer;
    setOffer(next);
    try {
      const r = saved(await api.updateJobRole(role.id, { offer_docs: offerWire(next) }));
      setOffer(offerRows(r));
      toastOk(ok);
    } catch (e) { setOffer(before); toastErr(e?.message || 'Could not save.'); }
  }
  async function savePacket(next, ok) {
    const before = packet;
    setPacket(next);
    try {
      const r = saved(await api.updateJobRole(role.id, { hiring_docs: next }));
      setPacket(packetRows(r));
      toastOk(ok);
    } catch (e) { setPacket(before); toastErr(e?.message || 'Could not save.'); }
  }
  // Duplicate From Role (Neil, 12/10/2026: "so that we don't have to start
  // from scratch each time"): the other role's offer and packet documents
  // replace this role's, in one save; this role keeps its own job description.
  const sources = roles.filter((r) => r.id !== role.id && hasPaperwork(r));
  async function copyFrom(src) {
    const nextOffer = offerRows(src);
    const nextPacket = packetRows(src);
    const go = async () => {
      try {
        const r = saved(await api.updateJobRole(role.id, { offer_docs: offerWire(nextOffer), hiring_docs: nextPacket }));
        setOffer(offerRows(r));
        setPacket(packetRows(r));
        toastOk(`Documents copied from ${src.name}. ${role.name} keeps its own job description.`);
      } catch (e) { toastErr(e?.message || 'Could not copy the documents.'); }
    };
    const filled = offer.some((d) => d.kind === 'doc') || packet.length > 0;
    if (filled && !(await dialog.confirm(`Replace ${role.name}'s offer and hiring packet documents with ${src.name}'s? ${role.name} keeps its own job description.`,
      { title: 'Duplicate From Role', confirmText: 'Replace' }))) return;
    await go();
  }
  const move = (list, i, by) => {
    const next = [...list];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    return next;
  };

  const hasJd = offer.some((d) => d.kind === 'jd');
  const src = jdSource(role);
  const jdTpl = role.jd_template?.id ? byId[role.jd_template.id] || { ...role.jd_template, state: role.jd_template.publishedVersion ? 'published' : 'draft' } : null;
  const jdLine = () => {
    if (src === 'file') return <div style={muted}>Uploaded file, {role.jd_file.pages} {role.jd_file.pages === 1 ? 'page' : 'pages'}</div>;
    if (src === 'template') return <TemplateMeta t={jdTpl} />;
    if (src === 'typed') return <div style={muted}>Typed duties, printed by the Job Description document</div>;
    return <div style={{ ...muted, color: '#a16207' }}>Not set yet - click Change to pick a template, upload a file or type the duties.</div>;
  };
  const jdTitle = src === 'file' ? role.jd_file.name : src === 'template' ? role.jd_template.name : '';
  const previewJd = src === 'file' ? () => api.roleJdFilePdf(role.id) : src === 'template' ? () => api.docTemplatePreviewPdf(role.jd_template.id) : null;
  const preview = (title, load) => setSheet({ preview: { title, load } });

  const offerIds = new Set(offer.filter((d) => d.kind === 'doc').map((d) => d.templateId));
  const packetIds = new Set(packet.map((d) => d.templateId));
  const addJd = () => { setSheet(null); saveOffer([{ kind: 'jd' }, ...offer], 'Job Description added back to the offer.'); };

  return (
    <div style={{ marginTop: 2 }}>
      {sources.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
          <select className="form-input" value="" aria-label="Duplicate From Role" style={{ width: 'auto', fontSize: 13 }}
            onChange={(ev) => { const src = sources.find((r) => r.id === ev.target.value); if (src) copyFrom(src); }}>
            <option value="">Duplicate From Role...</option>
            {sources.map((r) => <option key={r.id} value={r.id}>{r.name}{r.department ? ` - ${r.department}` : ''}</option>)}
          </select>
        </div>
      )}
      <h3 style={h2}>The Offer</h3>
      <p style={lead}>The candidate signs one document: the offer letter, then these in this order - each for every hire, or only for those hired in one country or state. Changes save as you make them.</p>
      <div role="list" aria-label="Sent with the offer letter" style={{ borderTop: '1px solid var(--line)' }}>
        <div role="listitem" style={rowStyle}>
          <span style={num}>1</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={name}>Offer Letter</div>
            <div style={muted}>Always first - the one for where the person is hired (California, India...)</div>
          </div>
        </div>
        {offer.map((d, i) => (d.kind === 'jd' ? (
          <div key="jd" role="listitem" data-offer-row="jd" style={rowStyle}>
            <span style={num}>{i + 2}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={name}>Job Description{jdTitle && <span style={{ fontWeight: 400 }}> - {jdTitle}</span>}</div>
              {jdLine()}
            </div>
            {previewJd && <button type="button" className="secondary-btn" style={smallBtn} onClick={() => preview(`${role.name} - Job Description`, previewJd)}>Preview</button>}
            <button type="button" className="secondary-btn" style={smallBtn} onClick={() => setSheet('jd')}>Change</button>
            <Arrows i={i} count={offer.length} label="Job Description" onMove={(at, by) => saveOffer(move(offer, at, by), 'Order saved.')} />
            <Remove label="Job Description" onClick={() => saveOffer(offer.filter((x) => x.kind !== 'jd'),
              `Job Description taken off - offers for ${role.name} go out without one. Add a Document brings it back.`)} />
          </div>
        ) : (
          <div key={d.templateId} role="listitem" data-offer-row={d.templateId} style={rowStyle}>
            <span style={num}>{i + 2}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={name}>{tplName(d.templateId)}</div>
              {templates && <TemplateMeta t={byId[d.templateId]} after={` - for ${hiresIn(d.country, d.region)}`} />}
            </div>
            {byId[d.templateId] && <button type="button" className="secondary-btn" style={smallBtn}
              onClick={() => preview(tplName(d.templateId), () => api.docTemplatePreviewPdf(d.templateId))}>Preview</button>}
            <button type="button" className="secondary-btn" style={smallBtn} disabled={!byId[d.templateId]}
              aria-label={`Change who ${tplName(d.templateId)} is for`} onClick={() => setSheet({ offerAt: i })}>Change</button>
            <Arrows i={i} count={offer.length} label={tplName(d.templateId)} onMove={(at, by) => saveOffer(move(offer, at, by), 'Order saved.')} />
            <Remove label={tplName(d.templateId)} onClick={() => saveOffer(offer.filter((_, j) => j !== i), `${tplName(d.templateId)} taken off the offer.`)} />
          </div>
        )))}
      </div>
      <button type="button" className="secondary-btn" style={{ ...smallBtn, marginTop: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}
        disabled={offer.length >= 11} onClick={() => setSheet('offer')} aria-label="Add a Document to the Offer"><Plus size={13} /> Add a Document</button>

      <h3 style={{ ...h2, marginTop: 30 }}>The Hiring Packet</h3>
      <p style={lead}>Signed after the offer is accepted, with the packet for where the person is hired. A document here is added to that packet, or takes the place of one of its documents - for every hire, or only for those hired in one country or state.</p>
      <div role="list" aria-label="Sent with the hiring packet" style={{ borderTop: '1px solid var(--line)' }}>
        {packet.length === 0 && <div style={{ ...rowStyle, ...muted, marginTop: 0, fontSize: 13 }}>Nothing extra - this role signs exactly what its place&apos;s packet holds.</div>}
        {packet.map((d, i) => (
          <div key={d.templateId} role="listitem" style={rowStyle}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={name}>{tplName(d.templateId)}</div>
              {templates && <TemplateMeta t={byId[d.templateId]}
                after={`${d.replaces ? ` - takes the place of ${tplName(d.replaces)}` : ' - added after the packet\'s own documents'} - for ${hiresIn(d.country, d.region)}`} />}
            </div>
            <button type="button" className="secondary-btn" style={smallBtn} disabled={!byId[d.templateId]}
              onClick={() => setSheet({ packetAt: i })}>Change</button>
            <Remove label={tplName(d.templateId)} onClick={() => savePacket(packet.filter((_, j) => j !== i), `${tplName(d.templateId)} taken off the packet.`)} />
          </div>
        ))}
      </div>
      <button type="button" className="secondary-btn" style={{ ...smallBtn, marginTop: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}
        onClick={() => setSheet('packet')} aria-label="Add a Document to the Hiring Packet"><Plus size={13} /> Add a Document</button>

      {sheet === 'jd' && <JobDescriptionSheet role={role} templates={templates} onSaved={saved} toastOk={toastOk} toastErr={toastErr} onClose={() => setSheet(null)} />}
      {(sheet === 'offer' || sheet?.offerAt !== undefined) && (() => {
        const at = sheet === 'offer' ? -1 : sheet.offerAt;
        const row = offer[at];
        return (
          <TemplatePicker title={row ? tplName(row.templateId) : 'Add a Document to the Offer'}
            subtitle={`${role.name} - it goes out after the documents already in the offer.`}
            templates={templates} takenIds={offerIds} takenWhy="already in the offer" askPlace whereItGoes={false}
            start={row ? { t: byId[row.templateId], country: row.country, region: row.region } : null}
            extra={hasJd || row ? [] : [{ key: 'jd', label: 'Job Description', hint: 'The role\'s own, right after the offer letter', onAdd: addJd }]}
            onClose={() => setSheet(null)}
            onAdd={(t, _replaces, place) => {
              setSheet(null);
              const entry = { kind: 'doc', templateId: t.id, country: place?.country || '', region: place?.region || '' };
              saveOffer(row ? offer.map((x, j) => (j === at ? entry : x)) : [...offer, entry], row ? 'Saved.' : `${t.name} added to the offer.`);
            }} />
        );
      })()}
      {(sheet === 'packet' || sheet?.packetAt !== undefined) && (() => {
        const at = sheet === 'packet' ? -1 : sheet.packetAt;
        const row = packet[at];
        return (
          <TemplatePicker title={row ? tplName(row.templateId) : 'Add a Document to the Hiring Packet'}
            subtitle={`${role.name} - signed with whatever packet the person is hired with.`}
            templates={templates} takenIds={packetIds} takenWhy="already in the packet" askPlace
            start={row ? { t: byId[row.templateId], replaces: row.replaces, country: row.country, region: row.region } : null}
            onClose={() => setSheet(null)}
            onAdd={(t, replaces, place) => {
              setSheet(null);
              const entry = { templateId: t.id, replaces, country: place?.country || '', region: place?.region || '' };
              savePacket(row ? packet.map((x, j) => (j === at ? entry : x)) : [...packet, entry], row ? 'Saved.' : `${t.name} added to the packet.`);
            }} />
        );
      })()}
      {sheet?.preview && (
        <Modal title={sheet.preview.title} onClose={() => setSheet(null)}>
          <div className="nx-fill" style={{ display: 'flex', flexDirection: 'column' }}>
            <PdfPreview label={`Preview of ${sheet.preview.title}`} load={sheet.preview.load} />
          </div>
        </Modal>
      )}
    </div>
  );
}
