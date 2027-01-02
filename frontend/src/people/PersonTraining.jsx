import { useCallback, useEffect, useState } from 'react';
import { api, saveBlob } from '../api';
import { formatDate } from '../lib/datetime';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { TabHead } from './shared';

// Training on a person's record (Neil, 01/01/2027: certificates "accessible by
// HR and their managers later if required so they can see the status"). Each
// course with where it stands, and its certificate to download. The server
// (GET /kb/people/{id}/training) decides who may look: HR for the person and
// their line of managers; anyone else gets nothing and sees no section. The
// same certificate is filed in the person's Egnyte folder, Training and
// Certificates (backend/kb_certificate.py).

const RED = 'hsl(var(--color-red))';

export function courseLine(c) {
  if (c.status === 'Completed') return { text: `Completed ${formatDate(c.completed_at, '')}${c.expires ? `, valid through ${formatDate(c.expires)}` : ''}` };
  if (c.status === 'Expired') return { text: `Expired ${formatDate(c.expires, '')}`, color: RED };
  const started = c.pct > 0 ? `${c.pct}% done` : 'Not started';
  if (c.days_overdue > 0) return { text: `${started}, ${c.days_overdue} ${c.days_overdue === 1 ? 'day' : 'days'} overdue`, color: RED };
  return { text: c.due_date ? `${started}, due ${formatDate(c.due_date)}` : started };
}

export default function PersonTraining({ employeeId, toastErr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const load = useCallback(() => {
    setErr(''); setData(null);
    api.kbPersonTraining(employeeId).then(setData).catch((e) => { if (e?.status === 404 || e?.status === 403) setData({ hidden: true }); else setErr(e?.message || 'Could not load their training.'); });
  }, [employeeId]);
  useEffect(() => { load(); }, [load]);
  const download = async (x) => {
    try { saveBlob(await api.kbCertificatePdf(x.id), `${x.serial}.pdf`); } catch (e) { toastErr?.(e?.message || 'Could not download the certificate.'); }
  };
  if (data?.hidden) return null;
  const courses = data?.courses || [];
  const certs = data?.certificates || [];
  const done = courses.filter((c) => c.status === 'Completed').length;
  const row = { display: 'flex', alignItems: 'baseline', gap: '4px 16px', flexWrap: 'wrap', padding: '9px 0', borderBottom: '1px solid var(--line)', fontSize: 13 };
  // a certificate whose course is no longer published still belongs to the person
  const loose = certs.filter((x) => !courses.some((c) => c.id === x.course_id));
  const cert = (x) => x && <button type="button" className="pr-quiet" onClick={() => download(x)} aria-label={`Download the certificate for ${x.course_title}`}>Download Certificate</button>;
  return (
    <section aria-label="Training">
      <TabHead title="Training">{courses.length > 0 && <span className="pr-ov-meta">{done} of {courses.length} done</span>}</TabHead>
      {err ? <ErrorBanner message={err} onRetry={load} /> : !data ? <SkeletonBlocks count={3} height={36} /> : courses.length + loose.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>No training assigned.</div>
      ) : (
        <>
          {courses.map((c) => {
            const s = courseLine(c);
            return (
              <div key={c.id} style={row}>
                <span style={{ flex: '1 1 220px', fontWeight: 600 }}>{c.title}</span>
                <span style={{ color: s.color || 'var(--muted)' }}>{s.text}</span>
                <span style={{ flex: '0 0 150px', textAlign: 'right' }}>{cert(certs.find((x) => x.course_id === c.id))}</span>
              </div>
            );
          })}
          {loose.map((x) => (
            <div key={x.id} style={row}>
              <span style={{ flex: '1 1 220px', fontWeight: 600 }}>{x.course_title}</span>
              <span style={{ color: 'var(--muted)' }}>Completed {formatDate(x.issued_on, '')}</span>
              <span style={{ flex: '0 0 150px', textAlign: 'right' }}>{cert(x)}</span>
            </div>
          ))}
          {certs.some((x) => x.filed) && <div style={{ fontSize: 12, color: 'var(--muted)', padding: '8px 0' }}>Certificates are also in their Egnyte folder, under Training and Certificates.</div>}
        </>
      )}
    </section>
  );
}
