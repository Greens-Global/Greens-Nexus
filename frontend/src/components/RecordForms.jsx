// The form entries linked to a record (Neil, 12/05/2026 - filing that follows
// the record). A vehicle check filed against a truck, an inspection made into
// a ticket: the entry is linked to that record in Forms (Review > Link), and
// until now it showed only in Forms. This lists them ON the record - the
// title, who, when and where it stands, never the answers - read from
// GET /forms/entries narrowed to the record, so the ONE form reach rule
// decides what this person sees. Like Mentioned In, it draws nothing at all
// until there is something to show, and a failed read is a quiet nothing.
//
//   <RecordForms refKey="ticket:<id>" />
//   <RecordForms refKey="property:<id>" papers frame={(title, body) => <Section ...>} />
//
// `papers` adds the way into Documents showing everything about the record.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { entriesQueryFor } from '../lib/documentLibrary';
import { entryState } from '../forms/formsModel';
import { formatDate } from '../lib/datetime';
import { openRecord, safeRef } from '../lib/recordKinds';
import PapersLink from './PapersLink';

const TONE = { green: 'hsl(var(--color-green))', amber: '#a16207', ink: 'var(--text-secondary)', muted: 'var(--text-secondary)' };
const SHOWN = 5;

const defaultFrame = (title, body) => (
  <div>
    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>{title}</div>
    {body}
  </div>
);

export default function RecordForms({ refKey, frame = defaultFrame, papers = false }) {
  const ref = safeRef(refKey || '');
  const [got, setGot] = useState({ ref: '', items: [], total: 0 });
  useEffect(() => {
    const query = entriesQueryFor(ref);
    if (!query) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getFormEntries(query))
      .then((r) => { if (live) setGot({ ref, items: Array.isArray(r?.items) ? r.items : [], total: r?.total || 0 }); })
      .catch(() => { if (live) setGot({ ref, items: [], total: 0 }); });
    return () => { live = false; };
  }, [ref]);
  if (!ref || got.ref !== ref || !got.items.length) return null;
  const more = Math.max(got.total, got.items.length) - Math.min(got.items.length, SHOWN);
  const body = (
    <div data-record-forms>
      <div role="list" aria-label="Form entries">
        {got.items.slice(0, SHOWN).map((e, i) => {
          const s = entryState(e.status);
          return (
            <button key={e.id} type="button" role="listitem" onClick={() => openRecord(`entry:${e.id}`)} title={`Open "${e.title || 'Form'}"`}
              style={{ display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'none', padding: '7px 0', cursor: 'pointer',
                fontFamily: 'inherit', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
              <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{e.title || 'Form'}</span>
              <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)' }}>
                {[e.submittedByName || e.submittedBy, formatDate(e.submittedAt, '')].filter(Boolean).join(', ')}
                {' - '}<span style={{ color: TONE[s.tone] || TONE.ink }}>{s.label}</span>
              </span>
            </button>
          );
        })}
      </div>
      {(more > 0 || papers) && (
        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
          {more > 0 && <span>and {more} more. </span>}
          {papers && <PapersLink refKey={ref}>See All in Documents</PapersLink>}
        </div>
      )}
    </div>
  );
  return frame(`Forms (${Math.max(got.total, got.items.length)})`, body);
}
