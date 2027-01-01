// People: the one Ask HR line over the list.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { Fragment, useState, useEffect } from 'react';
import { FileText } from 'lucide-react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { useRole } from '../contexts/RoleContext';
import { setPendingOpen } from '../lib/pendingOpen';
import { openFile } from '../lib/openFile';

// A small fact card: the record's four facts and the Team view's access strip.
// "Ask HR" (Neil, Oct 27 2026): requests are confidential HR tickets now, so
// HR works them on the ticket desk - this is the way in. The open HR tickets
// of the companies you are HR for, each opening its ticket, a link to the
// desk filtered to HR, and the requests from before the move (Earlier
// Requests, read-only - their files can still be added to the person's
// documents). An old request that could not be moved yet keeps its Resolve.
const ASK_HR_KIND = { document: 'Document Update', profile: 'Profile Change', question: 'HR Question', other: 'Other HR Request' };
export function EmployeeRequestsPanel({ toastOk, toastErr }) {
  const { can, myGrantedModules, actingAs } = useRole();
  const canOpenTickets = can('administrator') || myGrantedModules.has('tickets') || myGrantedModules.has('tasks');
  const [desk, setDesk] = useState(null);             // open HR tickets, null while loading
  const [failed, setFailed] = useState(false);
  const [reqs, setReqs] = useState([]);               // the old hr_self_requests rows
  const [resolving, setResolving] = useState(null);   // request id with the reply box open
  const [response, setResponse] = useState('');
  const [busy, setBusy] = useState(false);
  const [filedKind, setFiledKind] = useState('other');
  const [filed, setFiled] = useState({});             // request id -> true once added to docs
  useEffect(() => {
    if (actingAs) return;   // Ask HR is never opened through Act As - the server refuses it
    api.askHrDesk(true).then(r => setDesk(Array.isArray(r) ? r : [])).catch(() => setFailed(true));
    api.hrSelfRequests().then(r => setReqs(Array.isArray(r) ? r : [])).catch(() => {});
  }, [actingAs]);
  const stuck = reqs.filter(r => r.status === 'open' && !r.ticketId);   // not moved into a ticket yet
  if (failed) return <div style={{ fontSize: 13, color: 'var(--muted)', margin: '0 6px 14px' }}>Couldn&apos;t load the Ask HR requests.</div>;
  if (!desk || (desk.length === 0 && stuck.length === 0)) return null;
  const TYPE_LABEL = { document: 'Document update', profile: 'Profile change', question: 'Question', other: 'Request' };
  const openTicket = (id) => {
    const view = canOpenTickets ? 'tickets' : 'support';
    setPendingOpen('ticket', id);
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view } }));
    window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } }));
  };
  const openDesk = () => {
    setPendingOpen('ticket-desk', 'hr');
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'tickets' } }));
    window.dispatchEvent(new CustomEvent('nexus:ticket-desk', { detail: { desk: 'hr' } }));
  };
  const resolve = async (id) => {
    setBusy(true);
    try {
      await api.hrSelfRequestResolve(id, { response });
      setReqs(rs => rs.map(r => r.id === id ? { ...r, status: 'resolved', response } : r));
      setResolving(null); setResponse('');
      toastOk?.('Resolved - the employee has been notified');
    } catch (e) { toastErr?.(e?.message || 'Could not resolve'); }
    finally { setBusy(false); }
  };
  const viewAttachment = async (id) => {
    try { await openFile(() => api.hrSelfRequestAttachmentUrl(id)); }
    catch (e) { toastErr?.(e?.message || 'Could not open attachment'); }
  };
  const fileAttachment = async (id) => {
    try {
      await api.hrSelfRequestAttachToEmployee(id, filedKind);
      setFiled(p => ({ ...p, [id]: true }));
      toastOk?.("Added to the employee's documents");
    } catch (e) { toastErr?.(e?.message || 'Could not add to documents'); }
  };
  const attachmentRow = (r) => r.attachmentName && (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 7, flexWrap: 'wrap' }}>
      <button onClick={() => viewAttachment(r.id)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', cursor: 'pointer', color: 'hsl(var(--color-blue))', fontSize: 12, fontWeight: 600, fontFamily: 'Inter,sans-serif', padding: 0 }}>
        <FileText size={12} /> {r.attachmentName}
      </button>
      {filed[r.id] ? (
        <span style={{ fontSize: 12, color: 'hsl(var(--color-green))', fontWeight: 600 }}>✓ Added to their documents</span>
      ) : (
        <>
          <select className="form-input" value={filedKind} onChange={e => setFiledKind(e.target.value)}
            style={{ fontSize: 12, padding: '3px 22px 3px 8px', height: 'auto' }}>
            <option value="id">ID</option>
            <option value="contract">Contract</option>
            <option value="certificate">Certification</option>
            <option value="resume">Resume</option>
            <option value="other">Other</option>
          </select>
          <button className="secondary-btn" style={{ fontSize: 12, padding: '4px 10px' }}
            onClick={() => fileAttachment(r.id)}>
            Add to Employee Documents
          </button>
        </>
      )}
    </div>
  );
  // One quiet line (Neil, 12/29/2026: it was a blue box over the list and over
  // every person): how many are open, whose, and the way to the desk. Nothing
  // open = nothing drawn.
  const open = desk.length + stuck.length;
  const link = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'var(--ink)', textDecoration: 'underline', textUnderlineOffset: 3 };
  return (
    <div style={{ fontSize: 13, color: 'var(--muted)', margin: '0 6px 14px', lineHeight: 1.6 }}>
      <span style={{ fontWeight: 600, color: 'var(--ink)' }}>{open} Ask HR {open === 1 ? 'request' : 'requests'} open</span>
      {desk.length > 0 && <>{' from '}{desk.slice(0, 3).map((t, n) => (
        <Fragment key={t.id}>{n > 0 && ', '}<button type="button" style={link} onClick={() => openTicket(t.id)}
          title={`${ASK_HR_KIND[t.askHrKind] || 'HR Request'} #${t.code}, ${formatDate(t.createdAt)}${t.assigneeId ? '' : ' - unassigned'}`}>{t.requesterName}</button></Fragment>
      ))}{desk.length > 3 && ` and ${desk.length - 3} more`}</>}
      {desk.some(t => !t.assigneeId) && `, ${desk.filter(t => !t.assigneeId).length} unassigned`}
      {canOpenTickets && <>{' - '}<button type="button" style={link} onClick={openDesk}>Open HR Desk</button></>}
      {/* A request from before Ask HR ran through Tickets: answered right here. */}
      {stuck.map(r => (
        <div key={r.id} style={{ borderTop: '1px solid var(--line)', padding: '10px 0', marginTop: 10, color: 'var(--ink)' }}>
          <span style={{ fontWeight: 600 }}>{r.name}</span><span style={{ color: 'var(--muted)' }}> · {TYPE_LABEL[r.type] || r.type} · {formatDate(r.createdAt)}</span>
          <div style={{ marginTop: 3 }}>{r.message}</div>
          {attachmentRow(r)}
          {resolving !== r.id ? (
            <button className="secondary-btn" style={{ fontSize: 12, padding: '4px 10px', marginTop: 6 }} onClick={() => { setResolving(r.id); setResponse(''); }}>Resolve</button>
          ) : (
            <div style={{ marginTop: 8 }}>
              <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontSize: 13 }}
                placeholder="Reply to the employee (they see this in Workday)…" value={response} onChange={e => setResponse(e.target.value)} autoFocus />
              <div style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
                <button className="secondary-btn" style={{ fontSize: 12, padding: '5px 12px' }} onClick={() => setResolving(null)} disabled={busy}>Cancel</button>
                <button className="primary-btn" style={{ fontSize: 12, padding: '5px 14px' }} onClick={() => resolve(r.id)} disabled={busy}>{busy ? 'Resolving…' : 'Mark Resolved'}</button>
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
