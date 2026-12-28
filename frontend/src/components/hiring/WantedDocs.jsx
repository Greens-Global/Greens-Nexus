import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { api } from '../../api';
import { Spinner } from '../AsyncState';

// Documents We Need From Them (12/22/2026): the ID and bank papers a new hire
// uploads before signing. The same list in Settings (the starting list of a
// country), on Make An Offer, and on a hire's card.
export function WantedDocsList({ rows, onChange, disabled = false }) {
  const set = (i, patch) => onChange(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  return (
    <div style={{ width: '100%', maxWidth: 560 }}>
      {rows.map((r, i) => (
        <div key={r.id || i} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', padding: '6px 0' }}>
          <input className="form-input" style={{ flex: '1 1 240px', minWidth: 0 }} value={r.label} disabled={disabled} maxLength={80} autoFocus={r.fresh && !r.label}
            aria-label={`Document ${i + 1}`} placeholder="Document name" onChange={e => set(i, { label: e.target.value })} />
          <select className="form-input" style={{ flex: '0 0 108px' }} value={r.required ? 'yes' : 'no'} disabled={disabled}
            aria-label={`${r.label || `Document ${i + 1}`} is`} onChange={e => set(i, { required: e.target.value === 'yes' })}>
            <option value="yes">Required</option>
            <option value="no">Optional</option>
          </select>
          <button type="button" className="icon-btn" disabled={disabled} aria-label={`Remove ${r.label || `document ${i + 1}`}`}
            onClick={() => onChange(rows.filter((_, n) => n !== i))} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', padding: 6 }}><X size={14} /></button>
        </div>
      ))}
      {!disabled && (
        <button type="button" className="secondary-btn" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 6 }}
          onClick={() => onChange([...rows, { id: `new_${Date.now().toString(36)}`, label: '', required: true, fresh: true }])}><Plus size={13} /> Add Document</button>
      )}
    </div>
  );
}

// What is sent: an added row left without a name is dropped.
export const namedDocs = (rows) => rows.filter(r => r.label.trim()).map(({ id, label, required, swap }) => ({ id, label, required, swap: !!swap }));

const STATE = { received: 'Received', missing: 'Missing', another: 'Will Show Another' };

// On the offer's and the hire's card: what came in, each file one click away.
export default function WantedDocsCard({ ev, onChanged, toastOk, toastErr, readOnly = false }) {
  const docs = ev.documentsWanted || [];
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState('');
  const hire = ev.kind === 'hire';
  const open = hire ? ev.status === 'intake' : ev.kind === 'offer' && ['review', 'awaiting_sender', 'sent'].includes(ev.status);
  if (!open && (!docs.length || !hire)) return null;      // a signed offer's list is on its packet
  const failed = docs.find(d => d.filing === 'failed');

  async function run(key, fn, done) {
    setBusy(key);
    try { await fn(); if (done) { toastOk?.(done); setEdit(null); onChanged?.(); } }
    catch (e) { toastErr?.(e?.message || 'That did not work.'); }
    setBusy('');
  }
  async function view(d) {
    const tab = window.open('', '_blank');           // opened by the click, or the browser blocks it
    await run(d.id, async () => {
      try { const { url } = await api.hireFileUrl(d.fileId); if (tab) { tab.opener = null; tab.location.href = url; } }
      catch (e) { tab?.close(); throw e; }
    });
  }
  const small = { fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 };
  return (
    <div data-testid="wanted-docs" style={{ marginTop: 10, fontSize: 13 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <b style={{ flex: 1 }}>Documents We Need From Them</b>
        {open && !readOnly && !edit && <button type="button" className="secondary-btn" style={small} onClick={() => setEdit(docs)}>{docs.length ? 'Change List' : 'Ask For Documents'}</button>}
      </div>
      {edit ? (
        <>
          <WantedDocsList rows={edit} onChange={setEdit} disabled={!!busy} />
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 6 }}>
            <button type="button" className="secondary-btn" style={small} disabled={!!busy} onClick={() => setEdit(null)}>Cancel</button>
            <button type="button" className="primary-btn" style={small} disabled={!!busy} onClick={() => run('save', () => api.saveWantedDocs(ev.id, namedDocs(edit)), 'Document list saved.')}>
              {busy === 'save' && <Spinner size={12} />} Save List
            </button>
          </div>
        </>
      ) : docs.map(d => (
        <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
          <span style={{ flex: 1, minWidth: 0 }}>{d.label}{d.required ? '' : <span style={{ color: 'var(--muted)' }}> (optional)</span>}</span>
          {hire && <span style={{ color: d.state === 'received' ? 'hsl(var(--color-green))' : d.state === 'missing' && d.required ? 'hsl(var(--color-orange))' : 'var(--muted)' }}>
            {STATE[d.state]}{d.filing === 'filed' ? ', in Egnyte' : ''}</span>}
          {d.fileId && <button type="button" className="secondary-btn" style={{ ...small, padding: '3px 10px' }} disabled={!!busy} aria-label={`Open ${d.label}`} onClick={() => view(d)}>{busy === d.id ? <Spinner size={12} /> : 'Open'}</button>}
        </div>
      ))}
      {failed && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, color: 'hsl(var(--color-red))' }}>
          <span style={{ flex: 1 }}>Not filed in Egnyte: {failed.filingError}</span>
          {!readOnly && <button type="button" className="secondary-btn" style={small} disabled={!!busy} onClick={() => run('retry', () => api.retryHireFiles(ev.id), 'Filing again.')}>Retry Filing</button>}
        </div>
      )}
    </div>
  );
}
