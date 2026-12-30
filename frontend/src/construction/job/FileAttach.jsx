// One file on a job record (Round Two item 8, 11/06/2026; shared 12/29/2026):
// a signed subcontract, a lien waiver, a permit, a warranty, an as-built set.
// A PDF or a photo of the page goes into the job's own folder
// (lib/upload.uploadJobDocument - the server accepts only those links) and
// stays a link that opens in a new tab. Pick, drop, or Ctrl+V with the box in
// focus.
import { useState } from 'react';
import { Paperclip } from 'lucide-react';
import { filesFromPaste, uploadJobDocument } from '../lib/upload';

const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };

/** Attach one PDF or photo of a page - pick, drop, or Ctrl+V. */
export default function FileAttach({ projectId, url, name, onChange, label }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const take = async (file) => {
    if (!file) return;
    setBusy(true); setError('');
    let out;
    // The upload answers { error } and does not throw; if it ever does, the box must not stay "Attaching".
    try { out = await uploadJobDocument(file, { projectId }); } catch (e) { out = { error: e?.message || 'The file did not upload. Try again.' }; }
    setBusy(false);
    if (out.error) setError(out.error); else onChange({ url: out.url, name: out.name });
  };
  return (
    <div onPaste={(e) => { const f = filesFromPaste(e)[0]; if (f) { e.preventDefault(); take(f); } }}
      onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); take(e.dataTransfer.files?.[0]); }}
      tabIndex={0} aria-label={label} style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {url && <a href={url} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>{name || 'Open File'}</a>}
        <label className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13, cursor: 'pointer', margin: 0 }}>
          <Paperclip size={13} />{busy ? 'Attaching…' : url ? 'Replace' : 'Attach'}
          <input type="file" accept="application/pdf,image/*" hidden disabled={busy} onChange={(e) => { take(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
        {url && <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }} onClick={() => onChange({ url: '', name: '' })}>Clear</button>}
      </div>
      <span style={{ ...quiet, fontSize: 12 }}>A PDF or a photo of the page - or press Ctrl+V to paste one.</span>
      {error && <span role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</span>}
    </div>
  );
}
