// The role's job description, all in one sheet (Pranshu, 12/06/2026, mock
// https://claude.ai/artifact/D4ZTAXr5HiZyQSWwDQtQqG): it comes from a
// template (linked, live), an uploaded file, or typed duties - ONE of them.
// The offer sends the file when there is one, else the template, else the
// duties (hr_life_events._build_offer), so picking one here takes the others
// off: nothing is left that would quietly win over what was just chosen.
import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Upload, Eye, EyeOff, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { formatDate } from '../../lib/datetime';
import { dialog } from '../../ui/dialog';
import { Spinner } from '../AsyncState';
import SaveRow from '../SaveRow';
import { PdfPreview } from '../DocumentSidePanel';
import { isJdDoc } from '../../lib/templateCategories';
import { useIsMobile } from '../../lib/useIsMobile';
import { Modal } from '../../tasks/components';
import { TemplateList, rowStyle, muted, smallBtn } from './TemplatePicker';

const hint = { fontSize: 12, color: 'var(--muted)', lineHeight: 1.5, marginTop: 4 };
const iconBtn = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 };

// What goes out today: the file, else the template, else typed duties - '' when there is nothing.
export const jdSource = (role) => (role.jd_file?.name ? 'file' : role.jd_template?.id ? 'template'
  : (role.job_description || '').trim() ? 'typed' : '');

// The role's job description as a FILE (Neil, 11/03/2026): a PDF, or a Word
// file the server turns into one exactly as it looks. It goes out after the
// offer letter, page for page, instead of the typed duties. Uploading or
// removing saves at once - it is a file, not a typed field.
function JdFile({ role, onSaved, toastOk, toastErr }) {
  const f = role.jd_file || {};
  const input = useRef(null);
  const [busy, setBusy] = useState('');
  const [preview, setPreview] = useState('');
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  async function upload(file) {
    if (input.current) input.current.value = '';
    if (!file) return;
    setBusy('upload');
    try {
      onSaved?.(await api.uploadRoleJdFile(role.id, file));
      setPreview('');
      toastOk(`Uploaded - ${role.name} offers now send this file after the offer letter.`);
    } catch (e) { toastErr(e?.message || 'Could not upload the file.'); }
    setBusy('');
  }
  async function remove() {
    setBusy('remove');
    try {
      onSaved?.(await api.removeRoleJdFile(role.id));
      setPreview('');
      toastOk('Removed - offers for this role print the typed duties again.');
    } catch (e) { toastErr(e?.message || 'Could not remove the file.'); }
    setBusy('');
  }
  async function view() {
    if (preview) { setPreview(''); return; }
    setBusy('view');
    try { setPreview(URL.createObjectURL((await api.roleJdFilePdf(role.id)).blob)); } catch (e) { toastErr(e?.message || 'Could not open the file.'); }
    setBusy('');
  }

  const picker = (
    <input ref={input} type="file" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      style={{ display: 'none' }} aria-label="Job description file" onChange={e => upload(e.target.files?.[0])} />
  );
  if (!f.name) {
    return (
      <div style={{ border: '1px dashed var(--line)', borderRadius: 10, padding: 18, textAlign: 'center' }}>
        {picker}
        <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => input.current?.click()} style={iconBtn}>
          {busy === 'upload' ? <Spinner size={13} /> : <Upload size={13} />} Choose A PDF Or Word File
        </button>
        <div style={hint}>A Word file is turned into a PDF exactly as it looks. Up to 15 MB.</div>
      </div>
    );
  }
  return (
    <div style={{ padding: '4px 0' }}>
      {picker}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <FileText size={18} style={{ color: 'var(--pine)', flexShrink: 0 }} />
        <div style={{ flex: '1 1 200px', minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, wordBreak: 'break-word' }}>{f.name}</div>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            {f.pages} {f.pages === 1 ? 'page' : 'pages'}{f.uploadedAt ? ` - uploaded ${formatDate(f.uploadedAt)}` : ''}
          </div>
        </div>
        <button type="button" className="secondary-btn" disabled={!!busy} onClick={view} style={iconBtn}>
          {busy === 'view' ? <Spinner size={13} /> : preview ? <EyeOff size={13} /> : <Eye size={13} />} {preview ? 'Hide' : 'View'}
        </button>
        <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => input.current?.click()} style={iconBtn}>
          {busy === 'upload' ? <Spinner size={13} /> : <Upload size={13} />} Replace
        </button>
        <button type="button" className="secondary-btn" disabled={!!busy} onClick={remove} style={iconBtn} aria-label="Remove job description file">
          {busy === 'remove' ? <Spinner size={13} /> : <Trash2 size={13} />} Remove
        </button>
      </div>
      {preview && <iframe title={`${role.name} job description`} src={preview} style={{ width: '100%', height: 520, border: '1px solid var(--line)', borderRadius: 8, marginTop: 12 }} />}
    </div>
  );
}


const SOURCES = [
  ['typed', 'Paste or Type It', 'Copy it from Word or an email. It prints on its own pages after the offer or promotion letter'],
  ['template', 'A Template From Documents', 'Linked, not copied: each new offer prints its published wording as it stands that day'],
  ['file', 'Upload a File', 'A PDF, or a Word file turned into one exactly as it looks'],
];

export default function JobDescriptionSheet({ role, templates, onSaved, toastOk, toastErr, onClose }) {
  const [mode, setMode] = useState(() => jdSource(role) || 'typed');   // nothing yet: start on the paste box (Charmi, 12/28/2026)
  const [duties, setDuties] = useState(role.job_description || '');
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(false);
  const isMobile = useIsMobile();   // a phone's browser cannot draw a PDF in a page
  const listed = (role.offer_docs || []).map((d) => (templates || []).find((t) => t.id === d.templateId)).find(isJdDoc);
  const [sources, setSources] = useState([]);
  useEffect(() => { api.getJdSources().then((r) => setSources(Array.isArray(r) ? r : [])).catch(() => setSources([])); }, []);
  const dirty = duties !== (role.job_description || '');

  // Take the file off before something else goes out instead - it cannot be undone, so it is held.
  const fileOff = async (instead) => {
    if (!role.jd_file?.name) return true;
    return dialog.confirm(`${role.jd_file.name} is what goes out today. Remove it so ${instead} goes out instead? This can't be undone.`,
      { title: 'Remove The File', confirmText: 'Remove', doneText: 'Removed', hold: true, onConfirm: () => api.removeRoleJdFile(role.id) });
  };
  async function link(t) {
    if (!await fileOff(`"${t.name}"`)) return;
    setBusy(true);
    try {
      onSaved?.(await api.updateJobRole(role.id, { jd_template_id: t.id }));
      toastOk(`Linked - ${role.name} offers now send "${t.name}".`);
    } catch (e) { toastErr(e?.message || 'Could not save.'); }
    setBusy(false);
  }
  async function saveDuties() {
    if (!await fileOff('the typed duties')) return;
    setBusy(true);
    try {
      onSaved?.(await api.updateJobRole(role.id, { job_description: duties, ...(role.jd_template?.id ? { jd_template_id: '' } : {}) }));
      toastOk(`Saved - ${role.name} offers now print these duties.`);
    } catch (e) { toastErr(e?.message || 'Could not save.'); }
    setBusy(false);
  }
  // A file just uploaded wins anyway: unlink the template so the screen says what goes out.
  async function fileSaved(saved) {
    onSaved?.(saved);
    if (saved?.jd_file?.name && role.jd_template?.id) {
      try { onSaved?.(await api.updateJobRole(role.id, { jd_template_id: '' })); } catch { /* the file still wins at send */ }
    }
  }

  const sourceLabel = (s) => `${s.name} - ${s.companyName || 'Shared'}`;
  const copyOptions = useMemo(() => {
    const same = (s) => (s.name || '').trim().toLowerCase() === (role.name || '').trim().toLowerCase();
    return sources.filter((s) => s.id !== role.id).sort((a, b) => (same(b) - same(a)) || sourceLabel(a).localeCompare(sourceLabel(b)));
  }, [sources, role.id, role.name]);
  async function copyFrom(id) {
    const src = copyOptions.find((s) => s.id === id);
    if (!src) return;
    const has = (role.job_description || '').trim() || role.jd_file?.name || role.jd_template?.id;
    if (has && !await dialog.confirm(`Replace ${role.name}'s job description with the one from ${sourceLabel(src)}?`,
      { title: 'Copy Job Description', confirmText: 'Replace' })) return;
    setBusy(true);
    try {
      const saved = await api.copyRoleJd(role.id, id);
      onSaved?.(saved);
      setDuties(saved.job_description || '');
      setMode(jdSource(saved) || 'typed');
      toastOk(`Copied the job description from ${sourceLabel(src)}.`);
    } catch (e) { toastErr(e?.message || 'Could not copy the job description.'); }
    setBusy(false);
  }

  const linked = role.jd_template?.id || '';
  return (
    <Modal title="Job Description" onClose={onClose} width="620px" minHeight="70vh" isDirty={mode === 'typed' && dirty}
      footer={(
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', flexWrap: 'wrap' }}>
          {copyOptions.length > 0 && (
            <>
              <label htmlFor="jd-copy" style={{ fontSize: 13, color: 'var(--muted)' }}>Or copy from another role</label>
              <select id="jd-copy" className="form-input" value="" disabled={busy} onChange={(e) => copyFrom(e.target.value)} style={{ flex: '1 1 220px', minWidth: 0 }}>
                <option value="">Pick a role</option>
                {copyOptions.map((s) => <option key={s.id} value={s.id}>{sourceLabel(s)}{s.file ? ` (${s.file})` : ''}</option>)}
              </select>
            </>
          )}
          <button type="button" className="secondary-btn" onClick={onClose} style={{ marginLeft: 'auto' }}>Done</button>
        </div>
      )}>
      <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 16 }}>
        {role.name} - goes out after the offer letter.
      </div>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Where It Comes From</div>
      <div role="radiogroup" aria-label="Where the job description comes from" style={{ borderTop: '1px solid var(--line)' }}>
        {SOURCES.map(([key, label, line]) => (
          <label key={key} style={{ ...rowStyle, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="radio" name="jd-source" checked={mode === key} onChange={() => setMode(key)} style={{ marginTop: 2 }} />
            <span><span style={{ display: 'block', fontSize: 13, fontWeight: 600 }}>{label}{jdSource(role) === key ? ' - in use' : ''}</span>
              <span style={{ ...muted, display: 'block' }}>{line}</span></span>
          </label>
        ))}
      </div>

      <div style={{ marginTop: 22 }} className="nx-fill">
        {mode === 'template' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>Pick the Template</div>
              <button type="button" className="secondary-btn" style={smallBtn}
                onClick={() => window.open('/documents/documents-templates', '_blank', 'noopener')}>New in Documents</button>
            </div>
            {templates === null ? <Spinner size={16} /> : (
              <TemplateList templates={templates} searchLabel="Search job description templates"
                action={(t) => (t.id === linked
                  ? <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--wk-brand)' }}>Linked</span>
                  : <button type="button" className="secondary-btn" style={smallBtn} disabled={busy} onClick={() => link(t)} aria-label={`Use ${t.name}`}>Use</button>)} />
            )}
            {linked && (
              <button type="button" className="secondary-btn" style={{ ...smallBtn, marginTop: 12 }} disabled={busy}
                onClick={async () => { setBusy(true); try { onSaved?.(await api.updateJobRole(role.id, { jd_template_id: '' })); toastOk('Unlinked - offers print the typed duties again.'); } catch (e) { toastErr(e?.message || 'Could not save.'); } setBusy(false); }}>
                Unlink {role.jd_template?.name || 'the template'}
              </button>
            )}
          </>
        )}
        {mode === 'file' && <JdFile role={role} onSaved={fileSaved} toastOk={toastOk} toastErr={toastErr} />}
        {mode === 'typed' && (
          <>
            <textarea aria-label="Job Description (Duties)" className="form-input" rows={16} style={{ width: '100%', flexShrink: 0, resize: 'vertical', fontFamily: 'inherit' }}
              value={duties} onChange={(e) => setDuties(e.target.value)} placeholder={`Paste the ${role.name} job description here.`} />
            <div style={hint}>Headings and bullet points are kept. Nexus fills nothing in here - the name, pay and dates are in the letter.</div>
            {listed && <div style={{ ...hint, color: 'var(--ink)' }}>This role already sends &quot;{listed.name}&quot; with its offer, so that goes out instead of this text. Remove it from The Offer list to send this one.</div>}
            {duties.trim() && !isMobile && (
              <button type="button" className="secondary-btn" onClick={() => setShown(true)} style={{ ...iconBtn, marginTop: 10, alignSelf: 'flex-start' }}>
                <Eye size={13} /> See How It Prints
              </button>
            )}
            {shown && (
              <Modal title={`${role.name} - Job Description`} onClose={() => setShown(false)}>
                <div className="nx-fill" style={{ display: 'flex', flexDirection: 'column' }}>
                  <PdfPreview label={`Preview of ${role.name} - Job Description`} load={() => api.previewRoleJd(role.id, duties)} />
                </div>
              </Modal>
            )}
            <SaveRow dirty={dirty} busy={busy} onSave={saveDuties} onDiscard={() => setDuties(role.job_description || '')} />
          </>
        )}
      </div>
    </Modal>
  );
}
