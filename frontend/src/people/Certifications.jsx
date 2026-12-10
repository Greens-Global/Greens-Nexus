import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { FS } from '../lib/typeScale';
import { DateField } from '../tasks/components';
import { filesFromPaste } from '../tasks/lib';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import { SectionHead } from './shared';
import { BOX, DATE_BOX } from './lib';

// Certifications (Neil, 12/10/2026: "building certifications is good. I don't
// think we need a licenses section. Keep it simple."). A certification is a
// person's document of kind "certificate" with a name and, when it has one,
// an expiry date - the card itself is the file. The server's rule
// (backend/hr_certifications.py) says which one a later card with the same
// name REPLACED (`replaced` on the list); the daily reminders ring the
// person, their manager and HR before it expires. No licenses section, no
// list of what a job requires.

const SOON_DAYS = 30;   // the first day the expiry reminder rings by default

const todayIso = () => {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
};
const dayNum = (iso) => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };

export const certName = (d) => (d.title || '').trim() || d.fileName || 'Certification';

// The state words on a row, one rule for the list and its order.
// tone: 'red' expired, 'warn' expiring soon, 'ink' current, 'muted' no expiry / replaced.
export function certState(d, today = todayIso()) {
  if (d.replaced) return { words: 'Replaced', tone: 'muted', rank: 3 };
  const exp = (d.expiresOn || '').slice(0, 10);
  if (!exp) return { words: 'No expiry', tone: 'muted', rank: 2 };
  const days = dayNum(exp) - dayNum(today);
  if (days < 0) return { words: `Expired ${formatDate(exp)}`, tone: 'red', rank: 0, days };
  if (days === 0) return { words: 'Expires today', tone: 'warn', rank: 0, days };
  if (days <= SOON_DAYS) return { words: `Expires ${formatDate(exp)} - in ${days} day${days === 1 ? '' : 's'}`, tone: 'warn', rank: 1, days };
  return { words: `Expires ${formatDate(exp)}`, tone: 'ink', rank: 2, days };
}

export function sortCerts(rows, today = todayIso()) {
  return [...rows].sort((a, b) => {
    const sa = certState(a, today), sb = certState(b, today);
    if (sa.rank !== sb.rank) return sa.rank - sb.rank;
    return (a.expiresOn || '9999').localeCompare(b.expiresOn || '9999') || certName(a).localeCompare(certName(b));
  });
}

const TONE = { red: 'hsl(var(--color-red))', warn: 'var(--warn-fg)', ink: 'var(--ink)', muted: 'var(--muted)' };
const ROW = { display: 'flex', alignItems: 'center', gap: 14, padding: '9px 0', borderBottom: '1px solid var(--line)' };
const QUIET = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: FS.body, color: 'var(--ink)', textDecoration: 'underline', textDecorationColor: 'var(--line)', textUnderlineOffset: 3 };

function CertForm({ initial, withFile, saveLabel, busyLabel, doneLabel, onSave, onCancel, onDelete, name }) {
  const [title, setTitle] = useState(initial?.title || '');
  const [expiresOn, setExpiresOn] = useState(initial?.expiresOn || '');
  const [file, setFile] = useState(null);
  const ready = title.trim() && (!withFile || file);
  async function save() {
    if (!ready) return false;
    await onSave({ title: title.trim(), expiresOn, file });
    return onCancel;   // close once the check has been seen
  }
  return (
    <div onPaste={withFile ? (e) => { const f = filesFromPaste(e)[0]; if (f) { e.preventDefault(); setFile(f); } } : undefined}
      style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10, alignItems: 'center', padding: '10px 0', borderBottom: '1px solid var(--line)' }}>
      <input className="form-input" style={{ ...BOX, height: 38 }} value={title} autoFocus maxLength={120}
        aria-label="Certification name" placeholder="Name, like Forklift Operator" onChange={(e) => setTitle(e.target.value)} />
      <DateField value={expiresOn} onChange={(v) => setExpiresOn(v || '')} title="Expires (optional)" placeholder="Expires (optional)" style={DATE_BOX} />
      {withFile && (
        <label className="secondary-btn" style={{ fontSize: FS.body, cursor: 'pointer', justifySelf: 'start', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title="Choose the card or certificate, or press Ctrl+V to paste a picture of it">
          {file ? file.name : 'Choose the Card'}
          <input type="file" hidden accept="image/*,application/pdf" onChange={(e) => { setFile(e.target.files?.[0] || null); e.target.value = ''; }} />
        </label>
      )}
      <div style={{ display: 'flex', gap: 8, justifySelf: 'start' }}>
        <LoadingButton onClick={save} disabled={!ready} busyLabel={busyLabel} doneLabel={doneLabel}>{saveLabel}</LoadingButton>
        <button type="button" className="secondary-btn" onClick={onCancel}>Cancel</button>
        {onDelete && <HoldButton label="Delete" doneLabel="Deleted" size="sm" holdMs={HOLD_RECORD_MS}
          ariaLabel={`Delete ${name}`} onConfirm={onDelete} />}
      </div>
      {withFile && !file && <div style={{ gridColumn: '1 / -1', fontSize: FS.label, color: 'var(--muted)' }}>Choose a file or press Ctrl+V to paste a picture of the card.</div>}
    </div>
  );
}

export default function Certifications({ employeeId, canEdit = false, toastOk, toastErr }) {
  const [rows, setRows] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState('');
  const load = useCallback(() => {
    setLoadError('');
    return api.getEmployeeDocs(employeeId)
      .then((docs) => setRows((docs || []).filter((d) => d.kind === 'certificate')))
      .catch((e) => { setRows(null); setLoadError(e?.message || 'Could not load certifications.'); });
  }, [employeeId]);
  useEffect(() => { setRows(null); load(); }, [load]);

  async function add({ title, expiresOn, file }) {
    const form = new FormData();
    form.append('file', file);
    form.append('kind', 'certificate');
    form.append('title', title);
    if (expiresOn) form.append('expires_on', expiresOn);
    try { await api.uploadEmployeeDoc(employeeId, form); }
    catch (e) { toastErr?.(e?.message || 'Could not add the certification.'); throw e; }
    toastOk?.(`${title} added.`);
    await load();
  }
  async function update(d, { title, expiresOn }) {
    try { await api.updateEmployeeDoc(d.id, { title, expires_on: expiresOn || '' }); }
    catch (e) { toastErr?.(e?.message || 'Could not save the certification.'); throw e; }
    await load();
  }
  async function view(d) {
    try { const { url } = await api.getDocUrl(d.id); window.open(url, '_blank', 'noopener'); }
    catch (e) { toastErr?.(e?.message || 'Could not open the card.'); }
  }
  async function remove(d) {
    await api.deleteEmployeeDoc(d.id);
    toastOk?.(`${certName(d)} removed.`);
    await load();
  }

  const today = todayIso();
  return (
    <div data-testid="certifications">
      <SectionHead title="Certifications">
        {canEdit && !adding && (
          <button type="button" className="secondary-btn" onClick={() => { setAdding(true); setEditing(''); }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: FS.body, padding: '5px 11px' }}>
            <Plus size={13} /> Add
          </button>
        )}
      </SectionHead>
      {adding && (
        <CertForm withFile saveLabel="Add" busyLabel="Adding…" doneLabel="Added" onSave={add} onCancel={() => setAdding(false)} />
      )}
      {loadError ? <ErrorBanner message={loadError} onRetry={load} />
        : rows === null ? <SkeletonBlocks count={2} height={44} />
        : rows.length === 0 ? (!adding && <div style={{ fontSize: FS.body, color: 'var(--muted)', padding: '6px 0' }}>No certifications on file.</div>)
        : sortCerts(rows, today).map((d) => {
          if (editing === d.id) {
            return <CertForm key={d.id} initial={{ title: certName(d), expiresOn: (d.expiresOn || '').slice(0, 10) }}
              saveLabel="Save" busyLabel="Saving…" doneLabel="Saved" onSave={(v) => update(d, v)} onCancel={() => setEditing('')}
              name={certName(d)} onDelete={() => remove(d)} />;
          }
          const st = certState(d, today);
          return (
            <div key={d.id} style={ROW}>
              <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                <div style={{ fontSize: FS.body, fontWeight: 500, color: d.replaced ? 'var(--muted)' : 'var(--ink)', overflowWrap: 'anywhere' }}>{certName(d)}</div>
                <div style={{ fontSize: FS.label, color: 'var(--muted)' }}>
                  <span style={{ color: TONE[st.tone], fontWeight: st.tone === 'red' || st.tone === 'warn' ? 500 : 400, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {st.tone === 'warn' && <AlertTriangle size={12} aria-hidden="true" />}{st.words}
                  </span>
                  {' - '}{d.title ? `Filed ${formatDate(d.createdAt)}` : 'Not named yet, Edit to name it'}
                </div>
              </div>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 14 }}>
                <button type="button" style={QUIET} onClick={() => view(d)} aria-label={`View the ${certName(d)} card`}>View</button>
                {canEdit && <button type="button" style={QUIET} onClick={() => { setEditing(d.id); setAdding(false); }} aria-label={`Edit ${certName(d)}`}>Edit</button>}
              </span>
            </div>
          );
        })}
    </div>
  );
}
