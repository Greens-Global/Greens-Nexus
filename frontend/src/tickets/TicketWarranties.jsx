// Live warranties on a ticket (Neil, 12/04/2026, construction plan Round Two
// - Tickets; backend/ticket_warranties.py): a ticket on a property or a
// machine lists the warranties in force there today - Asset Management's
// Warranties rows and a construction job's not yet handed over - each as one
// hairline row: what it covers, who gives it, until when. Rules only, no AI.
// Once the ticket is resolved the desk may mark the work as WARRANTY WORK
// under one of them (Mark as Warranty Work, Clear) - a person's call, never
// made by itself. Nothing shows when there is nothing in force.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { NX } from '../tasks/theme';
import { formatDate } from '../lib/datetime';
import { label, field } from './ticketMeta';

const CLOSED = ['resolved', 'closed'];
const quiet = { fontSize: 12, color: NX.faint };
const link = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' };
const openJob = (id) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'ops', sub: `project:${id}:closeout` } }));

/** The warranties in force on this ticket's property / machine. null while loading or unavailable. */
function useTicketWarranties(ticketId, want) {
  const [state, setState] = useState({ id: null, data: null });
  useEffect(() => {
    if (!ticketId || !want) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getTicketWarranties(ticketId))
      .then((data) => { if (live) setState({ id: ticketId, data }); })
      .catch(() => { if (live) setState({ id: ticketId, data: null }); });
    return () => { live = false; };
  }, [ticketId, want]);
  const data = state.id === ticketId ? state.data : null;
  return [data, (next) => setState({ id: ticketId, data: next })];
}

function warrantyWords(w) {
  return [w.party, w.expiration ? `until ${formatDate(w.expiration, w.expiration)}` : ''].filter(Boolean).join(', ');
}

export default function TicketWarranties({ ticket }) {
  const want = !!(ticket?.propertyAssetId || ticket?.equipmentAssetId);
  const [data, setData] = useTicketWarranties(ticket?.id, want);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  if (!want || !data) return null;
  const list = data.warranties || [];
  const work = data.warrantyWork || {};
  if (!list.length && !work.id) return null;
  const closed = CLOSED.includes(ticket.status);
  const markIt = async (w) => {
    setBusy(w ? w.id : 'clear'); setError('');
    try {
      const r = await api.markTicketWarrantyWork(ticket.id, w ? { source: w.source, id: w.id } : { id: '' });
      setData({ ...data, warrantyWork: r.warrantyWork || {} });
    } catch (e) { setError(e.message || 'Could not save that.'); }
    setBusy('');
  };
  return (
    <div style={field}>
    <label style={label}>Warranties</label>
    <div data-ticket-warranties="" style={{ display: 'flex', flexDirection: 'column' }}>
      {work.id && (
        <div data-warranty-work={work.id} style={{ fontSize: 13, padding: '4px 0', color: NX.ink }}>
          Warranty work under <b>{work.scope}</b>{work.party ? ` (${work.party})` : ''}
          {data.canMark && <> · <button type="button" style={link} disabled={!!busy} onClick={() => markIt(null)}>Clear</button></>}
        </div>
      )}
      {list.map((w) => (
        <div key={`${w.source}:${w.id}`} data-warranty={w.id}
          style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, padding: '6px 0', borderTop: `1px solid ${NX.border}` }}>
          <span style={{ minWidth: 0, fontSize: 13, color: NX.ink }}>
            {w.scope}
            <span style={{ color: NX.faint }}>{warrantyWords(w) ? ` · ${warrantyWords(w)}` : ''}</span>
            {w.source === 'job' && w.jobId && (
              <span style={quiet}> · <button type="button" style={link} onClick={() => openJob(w.jobId)}>From the job {w.jobName}</button></span>
            )}
          </span>
          {data.canMark && closed && work.id !== w.id && (
            <button type="button" style={{ ...link, flexShrink: 0 }} disabled={!!busy} onClick={() => markIt(w)}>
              {busy === w.id ? 'Saving…' : 'Mark as Warranty Work'}
            </button>
          )}
        </div>
      ))}
      {data.canMark && !closed && list.length > 0 && !work.id && (
        <div style={quiet}>Covered work? Mark it as warranty work when you resolve the ticket.</div>
      )}
      {error && <div role="alert" style={{ fontSize: 12, color: NX.redInk }}>{error}</div>}
    </div>
    </div>
  );
}
