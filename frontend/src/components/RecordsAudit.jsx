// Records Audit (Pranshu, Oct 23 2026): who is missing something HR must have
// on file, or has a document past its expiry - the same list the morning bell
// sends HR (backend hr_record_audit.py). Shown at the top of People; nothing
// is shown when every record is complete.
import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { CountSkeleton } from './AsyncState';

// `row` (11/08/2026): one line inside People's Status card instead of the banner.
// `phrase` (12/09/2026): a phrase of People's summary sentence ("3 in Records
// Audit") - the same list behind it, no tile.
// `onReview` (12/16/2026): the phrase opens People > Tools > Records Audit,
// the full page, instead of the list in a sheet.
export default function RecordsAudit({ entityName, onOpen, onReview, refreshKey, row = false, phrase = false }) {
  // null while the read is out, 'failed' when it failed - neither is a real 0
  // (11/16/2026: a failed read showed "Records Audit 0").
  const [state, setState] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    api.getRecordsAudit().then(r => alive && setState(r?.people || [])).catch(() => alive && setState('failed'));
    return () => { alive = false; };
  }, [refreshKey]);
  const people = Array.isArray(state) ? state : [];
  if (!people.length && !row && !phrase) return null;
  const n = people.length;
  return (
    <>
      {phrase ? (
        state == null ? <span><CountSkeleton width="1.2em" /> in Records Audit</span>
          : state === 'failed' ? <span title="Couldn't load">Records Audit couldn&apos;t load</span>
          : n ? (
            <button type="button" className="nx-sum-btn tone-warn" onClick={() => (onReview ? onReview() : setOpen(true))} title="Who is missing something on file or has an expired document">
              {n} in Records Audit
            </button>
          ) : <span title="Every record has what HR must have on file">0 in Records Audit</span>
      ) : row ? (
        <button type="button" className="pp-stat" onClick={() => setOpen(true)} disabled={!n} title="Who is missing something on file or has an expired document">
          <span className="pp-stat-label">Records Audit</span>
          <b style={{ color: n ? 'var(--dk-amber-ink, #b45309)' : 'var(--ink)' }}>
            {state == null ? <CountSkeleton width="1.2em" /> : state === 'failed' ? <span title="Couldn't load">-</span> : n}
          </b>
        </button>
      ) : (
      <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', border: '1px solid rgba(180,83,9,0.35)', background: 'rgba(180,83,9,0.07)', borderRadius: 12, padding: '10px 14px', fontSize: 13, marginBottom: 14 }}>
        <AlertTriangle size={15} style={{ color: 'var(--dk-amber-ink, #b45309)', flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 200 }}>
          <b>Records Audit:</b> {n} {n === 1 ? 'person is' : 'people are'} missing something on file or {n === 1 ? 'has' : 'have'} an expired document.
        </span>
        <button type="button" className="secondary-btn" onClick={() => setOpen(true)} style={{ fontSize: 13 }}>Review</button>
      </div>
      )}
      {open && (
        <Modal title="Records Audit" onClose={() => setOpen(false)}>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12, lineHeight: 1.5 }}>
            Checked every morning. HR&apos;s department head and backup get one notification per company until these are fixed. Click a person to open their profile.
          </div>
          <div className="nx-fill" style={{ display: 'grid', gap: 8, alignContent: 'start' }}>
            {people.map(p => (
              <button key={p.id} type="button" onClick={() => { setOpen(false); onOpen?.(p.id); }}
                style={{ textAlign: 'left', border: '1px solid var(--line)', borderRadius: 10, padding: '9px 12px', background: 'var(--card)', cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>
                  {p.name} <span style={{ fontWeight: 500, color: 'var(--muted)', fontSize: 12 }}>{[p.jobTitle, entityName?.(p.company)].filter(Boolean).join(' - ')}</span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--dk-amber-ink, #b45309)', marginTop: 3 }}>{p.gaps.join(', ')}</div>
              </button>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
