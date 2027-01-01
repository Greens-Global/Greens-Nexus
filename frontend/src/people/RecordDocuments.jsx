// People: a person's Documents and Assets.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useCallback } from 'react';
import SendFederalFormMenu from '../components/SendFederalFormMenu';
import { Plus, Briefcase, ChevronRight, History } from 'lucide-react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import { SkeletonBlocks, ErrorBanner, Spinner } from '../components/AsyncState';
import { DateField } from '../tasks/components';
import { ensureStepUp, isStepUpRequired } from '../stepup/StepUp';
import { openFile } from '../lib/openFile';

// ── Documents (Phase 3) - private bucket, viewed via short-lived signed URLs ──
// A certificate is filed under Certifications (people/Certifications.jsx, 12/10/2026), not here.
const DOC_KINDS = [['resume', 'Resume'], ['id', 'ID'], ['contract', 'Contract'], ['other', 'Other']];

// Live read of what a person holds in Item Management (Section B5). No data is
// stored here - Items stays the single source of truth; this deep-links into it.
export function AssetsSection({ employee }) {
  const [data, setData] = useState(null);
  // A failed read says so with Retry - never "No assigned equipment" (11/11/2026).
  const [loadError, setLoadError] = useState('');
  const load = useCallback(() => {
    setLoadError(''); setData(null);
    api.getEmployeeAssets(employee.id).then(setData).catch(e => setLoadError(e?.message || 'Could not load assets.'));
  }, [employee.id]);
  useEffect(() => { load(); }, [load]);
  const goToItems = () => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'inventory', sub: 'active-checkouts' } }));
  const assignments = data?.assignments || [];
  const checkouts = data?.checkouts || [];
  const total = assignments.length + checkouts.length;

  const line = (icon, name, meta, key) => (
    <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
      {icon}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>{meta}</div>
      </div>
    </div>
  );

  return (
    <div>
      {/* The page's own heading (round 2, 12/27/2026): a title over a hairline,
          the count in words, the way into Item Management quiet at its end. */}
      <div className="pr-ov-head pr-tab-head">
        <h3>Assets</h3>
        {data && total > 0 && <span className="pr-ov-meta">{total} in hand</span>}
        <button type="button" className="pr-quiet" onClick={goToItems}>Open in Item Management <ChevronRight size={13} aria-hidden="true" /></button>
      </div>
      {loadError ? (
        <ErrorBanner message={loadError} onRetry={load} />
      ) : !data ? (
        <SkeletonBlocks count={4} height={40} />
      ) : total === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>
          {employee.workEmail ? 'No assigned equipment or active checkouts.' : 'No work email yet - provision the account to link assets.'}
        </div>
      ) : (
        <div>
          {assignments.map(a => line(
            <Briefcase size={14} style={{ color: 'hsl(var(--color-green))', flexShrink: 0 }} />,
            a.name, [a.serial && `SN ${a.serial}`, a.type, 'permanent assignment'].filter(Boolean).join(' · '), `a-${a.id}`))}
          {checkouts.map(c => line(
            <History size={14} style={{ color: 'hsl(var(--color-orange))', flexShrink: 0 }} />,
            c.itemName, [c.itemType, c.status === 'pending_receipt' ? 'awaiting receipt' : 'checked out', c.days && `${c.days}d`].filter(Boolean).join(' · '), `c-${c.id}`))}
        </div>
      )}
    </div>
  );
}

// `onFiled`: a file added or deleted can tick a checklist step by itself (an
// ID on file), so the page hears about it.
export function DocumentsSection({ employeeId, employee, onSent, onFiled, toastOk, toastErr, head = null }) {
  const [docs, setDocs] = useState(null);
  const [adding, setAdding] = useState(false);   // the upload row, opened from the title's line
  const [kind, setKind] = useState('other');
  // Expires (11/11/2026): the server always took one - the daily check reminds
  // HR before it and the Records Audit flags it after - but the upload never asked.
  const [expiresOn, setExpiresOn] = useState('');
  const [uploading, setUploading] = useState(false);
  // A failed read says so with Retry - never "No documents yet." (11/11/2026).
  const [loadError, setLoadError] = useState('');
  const load = useCallback(() => {
    setLoadError(''); setDocs(null);
    // Certifications have their own section above (people/Certifications.jsx).
    api.getEmployeeDocs(employeeId).then(rows => setDocs((rows || []).filter(d => d.kind !== 'certificate'))).catch(e => setLoadError(e?.message || 'Could not load documents.'));
  }, [employeeId]);
  useEffect(() => { load(); }, [load]);

  async function upload(file) {
    if (!file || uploading) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('kind', kind);
      if (expiresOn) form.append('expires_on', expiresOn);
      const doc = await api.uploadEmployeeDoc(employeeId, form);
      setDocs(prev => [doc, ...(prev || [])]);
      setExpiresOn(''); setAdding(false);
      toastOk(`${file.name} uploaded.`);
      onFiled?.();
    } catch (err) { toastErr(err?.message || 'Upload failed.'); }
    setUploading(false);
  }
  // A pay document (a paystub, a settlement, a contract that prints pay) asks
  // for the fresh Microsoft sign-in first, as the Pay tab does: once that is
  // done the file opens; a check that was canceled says nothing (People
  // review, 12/29/2026).
  async function view(doc, checked = false) {
    try { await openFile(() => api.getDocUrl(doc.id)); }
    catch (err) {
      if (!isStepUpRequired(err)) { toastErr(err?.message || 'Could not open document.'); return; }
      const up = checked ? { ok: false } : await ensureStepUp();
      if (up.ok) { await view(doc, true); return; }
      // `redirecting`: the page is on its way to Microsoft - nothing failed.
      if (!up.cancelled && !up.redirecting) toastErr('Identity check did not complete.');
    }
  }
  // Deleting removes the file for good, so it is held on its row (Hold to
  // confirm, HOLD_RECORD_MS); a refusal shows under the button.
  async function remove(doc) {
    await api.deleteEmployeeDoc(doc.id);
    setDocs(prev => (prev || []).filter(d => d.id !== doc.id));
    toastOk('Document removed.');
    onFiled?.();
  }
  const now = new Date();
  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const fmtSize = b => b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;

  const KIND_WORDS = Object.fromEntries(DOC_KINDS);
  // One title, what it carries quiet at its end; the upload row opens from
  // Upload and names its two boxes (round 2, 12/27/2026). A file's kind,
  // size and day are words under its name; Delete waits until the row is touched.
  return (
    <div>
      <div className="pr-ov-head pr-tab-head">
        <h3>Documents</h3>
        {head}
        {/* Federal forms (Neil, 11/02/2026): HR++ sends a W-4, I-9 or direct deposit form to this person. */}
        {employee && <SendFederalFormMenu employee={employee} toastOk={toastOk} toastErr={toastErr} onSent={onSent} />}
        {!adding && <button type="button" className="pr-quiet" onClick={() => setAdding(true)}><Plus size={13} aria-hidden="true" />Upload</button>}
      </div>
      {adding && (
        <div className="pr-line" style={{ flexWrap: 'wrap', gap: 12 }}>
          <label style={{ display: 'grid', gap: 3, fontSize: 12, color: 'var(--muted)' }}>What It Is
            <select className="form-input" value={kind} onChange={e => setKind(e.target.value)} style={{ padding: '0 10px', fontSize: 13, height: 34, width: 150 }}>
              {DOC_KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label style={{ display: 'grid', gap: 3, fontSize: 12, color: 'var(--muted)' }}>Expires (Optional)
            <DateField value={expiresOn} onChange={v => setExpiresOn(v || '')} title="Expires (optional)" placeholder="No expiry"
              style={{ fontSize: 13, width: 160, height: 34, padding: '0 10px', border: '1px solid var(--line)', borderRadius: 8 }} />
          </label>
          <label className="secondary-btn" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', alignSelf: 'end' }}>
            {uploading ? <Spinner size={12} /> : <Plus size={12} />} Choose a File
            <input type="file" hidden onChange={e => { upload(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
          <button type="button" className="pr-quiet" style={{ alignSelf: 'end', paddingBottom: 8 }} onClick={() => setAdding(false)}>Cancel</button>
        </div>
      )}
      {loadError ? <ErrorBanner message={loadError} onRetry={load} />
        : docs === null ? <SkeletonBlocks count={2} height={40} />
        : docs.length === 0 ? (!adding && <div className="pr-missing" style={{ padding: '6px 0' }}>No files yet.</div>)
        : docs.map(d => (
          <div key={d.id} className="pr-line">
            <div style={{ flex: 1, minWidth: 0 }}>
              <button onClick={() => view(d)} className="pr-doc-name">{d.fileName}</button>
              <div className="pr-line-sub">
                {[KIND_WORDS[d.kind] || d.kind, fmtSize(d.sizeBytes), d.createdAt && `added ${formatDate(d.createdAt)}`].filter(Boolean).join(' - ')}
                {d.expiresOn && <span style={{ color: d.expiresOn.slice(0, 10) < todayLocal ? 'hsl(var(--color-red))' : undefined }}> - {d.expiresOn.slice(0, 10) < todayLocal ? 'expired' : 'expires'} {formatDate(d.expiresOn)}</span>}
              </div>
            </div>
            <span className="pr-line-act"><HoldButton label="Delete" doneLabel="Deleted" size="sm" holdMs={HOLD_RECORD_MS}
              ariaLabel={`Delete ${d.fileName}`} onConfirm={() => remove(d)} /></span>
          </div>
        ))}
    </div>
  );
}
