// "From" - the record something was made from (One Record Reference, Neil,
// 12/05/2026). Only the ref is kept on the thing (`<kind>:<id>`, the one list
// in lib/recordKinds.js); the name is asked from GET /records/resolve, which
// answers by that record's own module's access rule. So this draws NOTHING
// until the name is here, and nothing at all for someone who may not open
// the record - never "a record you cannot open".
//
//   const from = useRecordName(task.originRef);          // null | { ref, kind, id, title, detail }
//   <FromRecord refKey={task.originRef} frame={(body) => <Row label="From">{body}</Row>} onOpened={close} />
import { useEffect, useState } from 'react';
import { api } from '../api';
import { RECORD_META, openRecord, safeRef } from '../lib/recordKinds';

/** The record `refKey` names, once the server has named it for this person; else null. */
export function useRecordName(refKey) {
  const ref = safeRef(refKey || '');
  const [got, setGot] = useState(null);
  useEffect(() => {
    if (!ref) return undefined;
    let alive = true;
    Promise.resolve().then(() => api.resolveRecords([ref]))
      .then((r) => { const row = r?.records?.[ref]; if (alive) setGot(row ? { ...row, ref } : { ref, none: true }); })
      .catch(() => { if (alive) setGot({ ref, none: true }); });   // a quiet extra: no banner for it
    return () => { alive = false; };
  }, [ref]);
  return ref && got && got.ref === ref && !got.none ? got : null;
}

export default function FromRecord({ refKey, frame = (body) => body, onOpened }) {
  const rec = useRecordName(refKey);
  if (!rec) return null;
  const meta = RECORD_META[rec.kind] || RECORD_META.note;
  const Icon = meta.icon;
  const name = rec.title || `Untitled ${meta.label}`;
  return frame(
    <button type="button" data-from-record={rec.ref} title={`Open ${meta.label}: ${name}`}
      onClick={() => { openRecord(rec.ref, rec); onOpened?.(); }}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', minWidth: 0, padding: '5px 8px', border: 'none', borderRadius: 7,
        background: 'transparent', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--accent)', textAlign: 'left',
      }}>
      <Icon size={14} style={{ flexShrink: 0 }} aria-hidden="true" />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      {rec.detail && <span style={{ fontWeight: 400, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 2 }}>{rec.detail}</span>}
    </button>,
    rec,
  );
}
