import { useRef, useState } from 'react';
import { ArrowRight, Camera, CheckCircle, Upload } from 'lucide-react';
import { publicIntake } from '../api';
import { filesFromPaste } from '../tasks/lib';
import { Spinner } from '../components/AsyncState';

// Upload Documents (12/22/2026) - the step between the details form and the
// hiring packet, on the same link. Only what HR asked for on the offer. Each
// file is saved the moment it is chosen, so they can leave and come back;
// Continue opens once every document that is not optional is there.
const ink = 'var(--ink, #111827)';
const muted = 'var(--muted, #6b7280)';
const quiet = { background: 'none', border: 'none', padding: '6px 0', cursor: 'pointer', fontSize: 13, fontWeight: 600, fontFamily: 'Inter,sans-serif', color: 'var(--dk-green-ink, #15803d)', display: 'inline-flex', alignItems: 'center', gap: 6 };
const TOUCH = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

function Row({ row, busy, disabled, problem, onFile, onRemove, onAnother }) {
  const pick = useRef(null);
  const camera = useRef(null);
  const chosen = (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f); };
  const done = row.fileName || row.another;
  return (
    <div role="group" aria-label={row.label} tabIndex={TOUCH ? undefined : 0} data-doc={row.id}
      onPaste={e => { const [f] = filesFromPaste(e); if (f && !disabled) { e.preventDefault(); onFile(f); } }}
      style={{ padding: '14px 0', borderTop: '1px solid var(--line, #e5e7eb)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 600, color: ink }}>
        <span style={{ flex: 1, minWidth: 0 }}>{row.label}{row.required ? '' : <span style={{ fontWeight: 400, color: muted }}> (optional)</span>}</span>
        {busy ? <Spinner size={16} /> : done && <CheckCircle size={16} aria-label="Done" style={{ color: 'hsl(142,60%,35%)', flexShrink: 0 }} />}
      </div>
      {row.fileName && <div style={{ fontSize: 13, color: muted, marginTop: 2, overflowWrap: 'anywhere' }}>{row.fileName}</div>}
      {row.another && <div style={{ fontSize: 13, color: muted, marginTop: 2 }}>You will show HR another document.</div>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 18px', marginTop: 2 }}>
        {TOUCH && <button type="button" style={quiet} disabled={disabled} onClick={() => camera.current?.click()}><Camera size={14} /> Take a Photo</button>}
        <button type="button" style={quiet} disabled={disabled} onClick={() => pick.current?.click()}><Upload size={14} /> {row.fileName ? 'Replace File' : 'Choose File'}</button>
        {row.fileName && <button type="button" style={{ ...quiet, color: muted }} disabled={disabled} onClick={onRemove}>Remove</button>}
        {row.swap && !row.fileName && (row.another
          ? <button type="button" style={{ ...quiet, color: muted }} disabled={disabled} onClick={onRemove}>Undo</button>
          : <button type="button" style={{ ...quiet, color: muted }} disabled={disabled} onClick={onAnother}>I Will Show HR Another Document</button>)}
      </div>
      <input ref={pick} type="file" accept="application/pdf,image/*" hidden aria-label={`${row.label} file`} onChange={chosen} />
      {TOUCH && <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={chosen} />}
      {problem && <div role="alert" style={{ fontSize: 13, color: 'hsl(0,65%,42%)', marginTop: 4 }}>{problem}</div>}
    </div>
  );
}

export default function HireUploads({ token, documents, onBack, onDone }) {
  const [rows, setRows] = useState(documents);
  const [busy, setBusy] = useState('');              // the row being saved, or 'finish'
  const [problem, setProblem] = useState({});        // { at: row id or 'finish', text }
  const left = rows.filter(r => r.required && !r.fileName && !r.another);

  async function run(at, fn, then) {
    setBusy(at); setProblem({});
    try { then(await fn()); }
    catch (e) { setProblem({ at, text: e.message || 'That did not work - please try again.' }); }
    setBusy('');
  }
  const change = (id, fn) => run(id, fn, out => setRows(out.documents));
  function upload(id, file) {
    if (file.size > 15 * 1024 * 1024) { setProblem({ at: id, text: 'That file is over 15 MB - please choose a smaller one.' }); return; }
    change(id, () => publicIntake.upload(token, id, file));
  }
  return (
    <div>
      <div style={{ fontSize: 18, fontWeight: 800, color: ink }}>Upload Your Documents</div>
      <div style={{ fontSize: 14, color: muted, margin: '6px 0 14px', lineHeight: 1.6 }}>
        A clear photo or a PDF, up to 15 MB each. Every file is saved as you add it, so you can come back to this link. Only HR sees them.
        {!TOUCH && ' Choose a file, or click a document and press Ctrl+V to paste a picture.'}
      </div>
      {rows.map(r => (
        <Row key={r.id} row={r} busy={busy === r.id} disabled={!!busy} problem={problem.at === r.id ? problem.text : ''}
          onFile={f => upload(r.id, f)} onRemove={() => change(r.id, () => publicIntake.removeFile(token, r.id))}
          onAnother={() => change(r.id, () => publicIntake.showAnother(token, r.id))} />
      ))}
      <div style={{ borderTop: '1px solid var(--line, #e5e7eb)', paddingTop: 14 }}>
        {left.length > 0 && <div aria-live="polite" style={{ fontSize: 13, color: muted, lineHeight: 1.6 }}>Still needed before you can sign: {left.map(r => r.label).join(', ')}.</div>}
        {problem.at === 'finish' && <div role="alert" style={{ fontSize: 13, color: 'hsl(0,65%,42%)' }}>{problem.text}</div>}
        <button type="button" disabled={!!busy || left.length > 0} onClick={() => run('finish', () => publicIntake.finish(token), onDone)}
          style={{ marginTop: 12, width: '100%', border: 'none', borderRadius: 12, padding: '13px 16px', background: '#14532d', color: '#fff', fontSize: 15, fontWeight: 700, cursor: busy || left.length ? 'default' : 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, fontFamily: 'Inter,sans-serif', opacity: busy || left.length ? 0.5 : 1 }}>
          {busy === 'finish' ? <Spinner size={16} /> : <ArrowRight size={16} />} Continue To Sign
        </button>
        <div style={{ textAlign: 'center' }}><button type="button" style={{ ...quiet, color: muted, marginTop: 8 }} disabled={!!busy} onClick={onBack}>Back To My Details</button></div>
      </div>
    </div>
  );
}
