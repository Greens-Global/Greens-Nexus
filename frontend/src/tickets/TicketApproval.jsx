// TicketApproval - split out of TicketsView.jsx (Oct 2026); the code below
// moved verbatim, see TicketsView.jsx for the module overview.
import { useEffect, useState } from 'react';
import { CheckCircle2, Send, X, ShieldAlert } from 'lucide-react';
import { api } from '../api';
import { NX, chip, btn, input as inputStyle } from '../tasks/theme';
import { PersonSelect, usePeople, AvatarName } from '../tasks/components';
import { fmtDate, APPROVAL_META } from './ticketMeta';
import LoadingButton from '../ui/LoadingButton';

// ── Approvals ────────────────────────────────────────────────────────────────
// A small status chip, shown wherever a ticket is listed.
function ApprovalChip({ ticket }) {
  const meta = APPROVAL_META[ticket.approvalStatus];
  if (!meta) return null;   // "none" - this ticket never needed approval
  // Smaller than the status chip beside it - same reasoning as SlaBadge.
  return <span style={{ ...chip(meta.color, meta.tint), fontSize: 11, padding: '1px 7px' }}>{meta.label}</span>;
}

// The approval panel, in two acts.
//
// 1. A parked request arrives with no approver: an Administrator picks who signs it
//    off and sends it. Nobody else can - a requester who chooses their own
//    approver has not been approved by anyone.
// 2. Once routed, the named approver sees the decision buttons, and so does an
//    Administrator - an approver who left must not hold a request for ever. A
//    desk supervisor may send it to somebody else (Change Approver). Nobody
//    decides a request they raised themselves, Administrators included.
//    Everyone else sees who it's waiting on, or what was decided and why.
function ApprovalPanel({ ticket: t, myEmail, myLevel = 1, nameOf, onDecided }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [approver, setApprover] = useState(null);
  const [itAdmin, setItAdmin] = useState(false);
  const [changing, setChanging] = useState(false);
  const people = usePeople();
  useEffect(() => {
    let alive = true;
    // canAct here, not onDesk - an administrator must be able to unstick a
    // request whose desk was mis-configured.
    // ...and a desk supervisor's: routing for approval is ticket_roles.can_manage_desk.
    api.getMyTicketAccess().then((r) => { if (alive) setItAdmin(!!r?.canAct && r?.canManageDesk !== false); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const status = t.approvalStatus || 'none';
  if (status === 'none') return null;

  const meta = APPROVAL_META[status];
  const me = (myEmail || '').toLowerCase();
  const mine = (t.approverId || '').toLowerCase() === me;
  const raisedByMe = (t.requesterId || '').toLowerCase() === me;
  // Resolved some other way while it waited: nothing is left to sign off.
  const over = ['resolved', 'closed'].includes(t.status);
  // Not yet routed. The desk's step, not the approver's.
  const needsRouting = status === 'pending' && !over && (!t.approverId || changing);
  const canDecide = (mine || myLevel >= 4) && !raisedByMe;

  const sendForApproval = async () => {
    if (!approver) { setErr('Choose who should approve this.'); return false; }
    setErr(''); setBusy('send');
    // The button shows its check first; the ticket is read again (and this
    // step leaves the screen) once that has been seen.
    try { await api.requestTicketApproval(t.id, approver, note.trim()); return () => { setChanging(false); setApprover(null); setNote(''); onDecided?.(); }; }
    catch (e) { setErr(e.message || String(e)); throw e; } finally { setBusy(''); }
  };

  const decide = async (decision) => {
    // The backend requires a reason to reject; ask here rather than fail the call.
    if (decision === 'reject' && !note.trim()) {
      setErr('A reason is required to reject.');
      return;
    }
    setErr(''); setBusy(decision);
    try { await api.decideTicketApproval(t.id, decision, note.trim()); await onDecided?.(); }
    catch (e) { setErr(e.message || String(e)); } finally { setBusy(''); }
  };

  return (
    <div style={{ border: `1px solid ${meta.color}`, background: meta.tint, borderRadius: 10, padding: 14, marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: status === 'pending' ? 10 : 6 }}>
        <ShieldAlert size={15} style={{ color: meta.color }} />
        <span style={{ fontSize: 13, fontWeight: 700, color: NX.ink }}>{meta.label}</span>
        {t.approverId && (
          <span style={{ fontSize: 13, color: NX.dim }}>
            {status === 'pending' ? 'waiting on ' : 'by '}<AvatarName email={t.approverId} name={nameOf(t.approverId)} size={18}>{mine ? 'you' : nameOf(t.approverId)}</AvatarName>
          </span>
        )}
        {t.approvalDecidedAt && <span style={{ fontSize: 12, color: NX.faint, marginLeft: 'auto' }}>{fmtDate(t.approvalDecidedAt)}</span>}
      </div>

      {needsRouting ? (
        itAdmin ? (
          <>
            <div style={{ fontSize: 12, color: NX.dim, marginBottom: 8 }}>
              {changing ? `Choose who signs it off instead of ${nameOf(t.approverId)}.` : 'This request needs approval before it can be assigned. Choose who signs it off.'}
            </div>
            <div style={{ marginBottom: 8 }}>
              <PersonSelect value={approver} people={people.filter((p) => ![(t.requesterId || '').toLowerCase(), (t.approverId || '').toLowerCase()].includes((p.email || '').toLowerCase()))}
                onChange={setApprover} placeholder="Select approver" />
            </div>
            <input value={note} onChange={(e) => setNote(e.target.value)}
              placeholder="Note for the approver (optional)"
              style={{ ...inputStyle, marginBottom: 8 }} />
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <LoadingButton className="" style={btn('primary')} icon={<Send size={14} />} onClick={sendForApproval} disabled={!!busy}
                busyLabel="Sending…" doneLabel="Sent">Send for Approval</LoadingButton>
              {changing && <button type="button" onClick={() => { setChanging(false); setErr(''); }} disabled={!!busy} style={btn('ghost')}>Cancel</button>}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 13, color: NX.dim }}>
            Waiting for IT to send this for approval. It can't be worked on until it's approved.
          </div>
        )
      ) : status === 'pending' && !over ? (<>
        {canDecide ? (
          <>
            <div style={{ fontSize: 12, color: NX.dim, marginBottom: 8 }}>
              {!mine && `You can decide this for ${nameOf(t.approverId)}. `}Approving releases this ticket for assignment. Rejecting closes it.
            </div>
            <input value={note} onChange={(e) => setNote(e.target.value)}
              placeholder="Reason (required to reject, optional to approve)"
              style={{ ...inputStyle, marginBottom: 8 }} />
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button onClick={() => decide('approve')} disabled={!!busy} style={btn('primary')}>
                <CheckCircle2 size={14} /> {busy === 'approve' ? 'Approving…' : 'Approve'}
              </button>
              <button onClick={() => decide('reject')} disabled={!!busy} style={{ ...btn('outline'), color: NX.redInk, borderColor: NX.red }}>
                <X size={14} /> {busy === 'reject' ? 'Rejecting…' : 'Reject'}
              </button>
            </div>
          </>
        ) : (
          <div style={{ fontSize: 13, color: NX.dim }}>
            This request can't be worked on until it's approved.{raisedByMe && (mine || myLevel >= 4) ? ' You raised it, so somebody else has to decide it.' : ''}
          </div>
        )}
        {itAdmin && (
          <button type="button" onClick={() => { setChanging(true); setErr(''); setNote(''); }} disabled={!!busy}
            style={{ ...btn('ghost'), padding: '4px 0', marginTop: 8, fontSize: 13 }}>Change Approver</button>
        )}
      </>
      ) : t.approvalNote ? (
        <div style={{ fontSize: 13, color: NX.dim }}>“{t.approvalNote}”</div>
      ) : null}
      {err && <div style={{ marginTop: 8, fontSize: 13, color: NX.redInk, fontWeight: 600 }}>{err}</div>}
    </div>
  );
}

export { ApprovalChip, ApprovalPanel };
