// The Job's Changes tab (Neil, 11/03/2026, plan phase 3 "Extra Work Signed on
// Site"). Field Tickets: time and material written and signed on site
// (FieldTicketSheet - works with no signal). Change Orders: a job manager
// prices a signed ticket (or writes one), names the owner or client who
// signs, and - when someone inside the company must approve first - an
// approver, who finds it in their Approvals inbox. Sending makes ONE Nexus
// Sign envelope; the signature moves the job's contract value and target
// finish (the server, once). Money shows only to the people who may see the
// contract value; the crew sees their field tickets.
//
// 12/29/2026 (Neil): a change order can also be made WITH A SUB, against one
// of the job's commitments - no client signature and no Nexus Sign. Approving
// it (the named approver, or a job manager when nobody is named) raises that
// commitment once; Void takes it back. A field ticket opens to its labor,
// materials, photos and signature, and a job manager can void one sent by
// mistake (held).
import { useMemo, useState } from 'react';
import { FileSignature, Send, Check, Undo2, X } from 'lucide-react';
import { api } from '../../api';
import { useRole } from '../../contexts/RoleContext';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import { StatusLabel } from '../StateWord';
import NewButton from '../../components/NewButton';
import { Modal } from '../../tasks/components';
import LoadingButton from '../../ui/LoadingButton';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { dialog } from '../../ui/dialog';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { CARD, LINE, TONE, personName } from '../ui';
import Empty from '../Empty';
import { clientId, useLoad } from '../lib/job';
import { usd } from '../lib/money';
import { loadChanges } from '../constructionOffline';
import FieldTicketSheet from './FieldTicketSheet';
import { formatHoursWords } from '../../lib/hoursText';

const CO_STATUS = {
  draft: { label: 'Draft', color: TONE.slate },
  awaiting_approval: { label: 'Awaiting Approval', color: TONE.yellow },
  sending: { label: 'Sending', color: TONE.slate },
  sent: { label: 'Sent', color: TONE.blue },
  signed: { label: 'Signed', color: TONE.green },
  approved: { label: 'Approved', color: TONE.green },
  declined: { label: 'Declined', color: TONE.red },
  void: { label: 'Void', color: TONE.gray },
};
const TICKET_STATUS = {
  open: { label: 'Not Signed', color: TONE.slate },
  signed: { label: 'Signed', color: TONE.green },
  priced: { label: 'Priced', color: TONE.blue },
  void: { label: 'Void', color: TONE.gray },
};

// One way to say a dollar on the job page (lib/money.usd): a credit reads
// ($500.00) here as it does on Money.
const money = usd;
const days = (n) => (n ? `${n > 0 ? '+' : ''}${n} day${Math.abs(n) === 1 ? '' : 's'}` : 'No schedule change');
const quiet = { fontSize: 13, color: 'var(--text-secondary)' };
const bold = { color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' };
const small = { padding: '6px 12px', fontSize: 13, minHeight: 36 };
const isSub = (co) => co?.kind === 'sub' || !!co?.commitmentId;
// A change with a sub is settled when it is Approved; one with the client when it is Signed.
const settled = (co) => co.status === 'approved';
// A sub's change can be voided while it is a draft, waits for its approver, or is approved (the server takes it back).
const SUB_VOID = ['draft', 'awaiting_approval', 'approved'];

/** The contract in one sentence, each part only when it is true (it used to
 *  say "No contract value is set on this job, including $5,000.00 of approved changes"). */
function contractWords(data) {
  const t = data?.totals || {};
  // The server's contract value already holds every signed change (12/29/2026): the signed total
  // is said as part of it, never added to it again. What the client has not decided is `clientPending`
  // (drafts are their own figure and move nothing); a change with a sub never moves the contract.
  const cv = Number(data?.contractValue) || 0;
  const signed = t.clientSigned ?? t.signed ?? 0;
  const pending = t.clientPending ?? t.pending ?? 0;
  const parts = [];
  if (cv) parts.push(<span key="cv">The contract is <b style={bold}>{money(cv)}</b>{signed ? <>, with <b style={bold}>{money(signed)}</b> of approved changes in it</> : ''}.</span>);
  else parts.push(<span key="cv">No contract value is set on this job{signed ? <>, so the <b style={bold}>{money(signed)}</b> of approved changes was not added to one</> : ''}.</span>);
  if (pending) parts.push(<span key="p"> <b style={bold}>{money(pending)}</b> of changes is not decided yet{cv ? <> - with it the contract would come to <b style={bold}>{money(cv + pending)}</b></> : ''}.</span>);
  if (t.subApproved) parts.push(<span key="s"> <b style={bold}>{money(t.subApproved)}</b> of changes with subs is approved.</span>);
  if (t.draft) parts.push(<span key="d"> <b style={bold}>{money(t.draft)}</b> is still in draft.</span>);
  if (data?.targetFinishOn) parts.push(<span key="f"> Target finish {formatDate(data.targetFinishOn, '')}.</span>);
  return parts;
}

function COSheet({ project, data, from, co, commitments, lines = [], onClose, onSaved }) {
  const signed = (data.fieldTickets || []).filter((t) => t.status === 'signed');
  // Picking a ticket brings its words and who signed it (12/27/2026: it brought nothing).
  const pickTicket = (id) => {
    setTicket(id);
    const t = signed.find((x) => x.id === id);
    if (t) setF((x) => ({ ...x, title: (t.description || '').split('\n')[0].slice(0, 120), description: t.description || '', signer_name: t.customerName || t.signedName || x.signer_name, signer_email: t.customerEmail || x.signer_email }));
  };
  const [ticket, setTicket] = useState(from?.id || '');
  const src = signed.find((t) => t.id === ticket) || from || null;
  // Who the change is with: the client (signed in Nexus Sign), or one of the
  // job's commitments - a sub's price for extra work, approved inside the
  // company. Set when it is made; an existing one keeps its side.
  const [withId, setWithId] = useState(co?.commitmentId || '');
  const sub = co ? isSub(co) : !!withId;
  const [f, setF] = useState(() => ({
    title: co?.title || (src ? (src.description || '').split('\n')[0].slice(0, 120) : ''),
    reason: co?.reason || 'owner_request', description: co?.description || src?.description || '',
    amount: co ? String(co.amount) : '', schedule_impact_days: co ? String(co.scheduleImpactDays || 0) : '0',
    approver_email: co?.approverEmail || '',
    // Round Three (11/11/2026): a new one defaults to the job's client contact.
    signer_name: co ? (co.signerName || '') : (src?.customerName || project.clientContactName || ''),
    signer_email: co ? (co.signerEmail || '') : (src?.customerEmail || project.clientContactEmail || ''),
  }));
  // The budget line an approved change lands on (optional, 12/29/2026): with none it is carried on "Approved Changes".
  const [costCode, setCostCode] = useState(co?.costCode || '');
  // A change with a sub starts on that commitment's own budget line; still theirs to change.
  const pickWith = (id) => {
    setWithId(id);
    const code = commitments.find((c) => c.id === id)?.costCode || '';
    setCostCode(lines.some((b) => b.code === code) ? code : '');
  };
  const [error, setError] = useState('');
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  // The server's list: the job's managers, the company's, and the Super Administrators (12/29/2026).
  const approvers = data.approvers || [...new Set(project.managerEmails || [])].map((e) => ({ email: e, name: personName(e, project.names) }));
  // Over the company's limit it needs a second person (construction_change_limit.py; the server refuses it too).
  const over = data.limit > 0 && Number(f.amount || 0) > data.limit;
  const needsApprover = over && !f.approver_email;
  const save = async () => {
    setError('');
    const body = { ...f, amount: Number(f.amount || 0), schedule_impact_days: parseInt(f.schedule_impact_days || '0', 10) || 0 };
    if (sub) { body.signer_name = ''; body.signer_email = ''; }
    try {
      if (co) await api.updateChangeOrder(co.id, body);
      else await api.createChangeOrder(project.id, { ...body, id: clientId('co'), ...(costCode ? { cost_code: costCode } : {}), ...(sub ? { commitment_id: withId } : ticket ? { field_ticket_id: ticket } : {}) });
    } catch (e) { setError(e.message || 'Could not save the change order.'); throw e; }
    return () => onSaved();
  };
  return (
    <Modal title={co ? `Change Order ${co.number}` : 'New Change Order'} onClose={onClose} width={720}
      footer={(
        <>
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <LoadingButton onClick={save} disabled={!f.title.trim()}>Save Draft</LoadingButton>
        </>
      )}>
      {error && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginBottom: 10, flexShrink: 0 }}>{error}</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flexShrink: 0 }}>
        {!co && (
          <label className="form-label cj-label">With
            <select className="form-input" aria-label="With" value={withId} onChange={(e) => pickWith(e.target.value)}>
              <option value="">The client - signed in Nexus Sign</option>
              {commitments.map((c) => <option key={c.id} value={c.id}>{c.number} {c.vendorName}{c.title ? ` - ${c.title}` : ''}</option>)}
            </select>
          </label>
        )}
        {sub && <div style={quiet} data-co-with-sub="">{co ? `With ${co.vendorName || 'a sub'}. ` : ''}A change with a sub needs no client signature: once it is approved, the commitment rises by this amount and it counts as an approved change in the budget.</div>}
        {!co && !sub && (
          <label className="form-label cj-label">From a Field Ticket
            <select className="form-input" value={ticket} onChange={(e) => pickTicket(e.target.value)}>
              <option value="">None - write it from scratch</option>
              {signed.map((t) => <option key={t.id} value={t.id}>{t.number} · {formatDate(t.workDate, t.workDate)} · {(t.description || '').slice(0, 50)}</option>)}
            </select>
          </label>
        )}
        <label className="form-label cj-label">Title<input className="form-input" value={f.title} onChange={set('title')} placeholder="e.g. Move the gas line" /></label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
          <label className="form-label cj-label">Reason
            <select className="form-input" value={f.reason} onChange={set('reason')}>
              {(data.reasons || []).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </label>
          <label className="form-label cj-label">Amount ($)<input className="form-input" type="number" step="0.01" inputMode="decimal" value={f.amount} onChange={set('amount')} placeholder="e.g. 4200" /></label>
          <label className="form-label cj-label">Schedule Impact (Days)<input className="form-input" type="number" step="1" value={f.schedule_impact_days} onChange={set('schedule_impact_days')} /></label>
        </div>
        {!co && lines.length > 0 && (
          <label className="form-label cj-label">Budget Line (optional)
            <select className="form-input" aria-label="Budget Line" value={costCode} onChange={(e) => setCostCode(e.target.value)}>
              <option value="">None - carried on Approved Changes</option>
              {lines.map((b) => <option key={b.code} value={b.code}>{b.label && b.label !== b.code ? `${b.code} - ${b.label}` : b.code}</option>)}
            </select>
          </label>
        )}
        <label className="form-label cj-label">Description<textarea className="form-input" rows={4} value={f.description} onChange={set('description')} /></label>
        {!sub && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
            <label className="form-label cj-label">Owner or Client Who Signs<input className="form-input" value={f.signer_name} onChange={set('signer_name')} placeholder="Their name" /></label>
            <label className="form-label cj-label">Their Email<input className="form-input" type="email" value={f.signer_email} onChange={set('signer_email')} placeholder="Where Nexus Sign sends it" /></label>
          </div>
        )}
        <label className="form-label cj-label">{sub ? 'Who Approves It' : over ? 'Approve Inside the Company First' : 'Approve Inside the Company First (optional)'}
          <select className="form-input" aria-label={sub ? 'Who Approves It' : 'Approve Inside the Company First'} value={f.approver_email} onChange={set('approver_email')}>
            <option value="">{over ? 'Pick who approves it' : sub ? 'Any job manager' : 'No one - send it straight to the owner'}</option>
            {f.approver_email && !approvers.some((a) => a.email === f.approver_email) && <option value={f.approver_email}>{co?.approverName || personName(f.approver_email, project.names)}</option>}
            {approvers.map((a) => <option key={a.email} value={a.email}>{a.name}</option>)}
          </select>
        </label>
        {over && (
          <div data-over-limit="" style={needsApprover ? { fontSize: 13, color: 'hsl(var(--color-red))' } : quiet}>
            Over the company&apos;s limit of {money(data.limit)}, so someone else must approve it first.{needsApprover ? ' You can save it as a draft until you pick who.' : ''}
          </div>
        )}
      </div>
    </Modal>
  );
}

// A field ticket, opened: what the crew wrote and the customer signed. Read
// only - nothing here is priced. A job manager can void one sent by mistake.
function TicketSheet({ tk, canVoid, onClose, onVoided }) {
  const st = TICKET_STATUS[tk.status] || TICKET_STATUS.open;
  const labor = (tk.labor || []).filter((l) => l.name || l.hours);
  const materials = tk.materials || [];
  const photos = tk.photoUrls || [];
  const h = { fontSize: 15, fontWeight: 600, margin: '18px 0 6px' };
  const line = { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '6px 0', ...LINE, fontSize: 14 };
  return (
    <Modal title={`Field Ticket ${tk.number}`} onClose={onClose} width={720} noguard>
      <div style={{ flexShrink: 0 }} data-ticket-sheet={tk.id}>
        <div style={quiet}>
          {[formatDate(tk.workDate, tk.workDate), tk.createdByName ? `Written by ${tk.createdByName}` : '', tk.customerName ? `For ${tk.customerName}` : ''].filter(Boolean).join(' · ')}
          {' · '}<StatusLabel size="sm" label={st.label} color={st.color} />
        </div>
        <p style={{ fontSize: 14, lineHeight: 1.5, margin: '10px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{tk.description}</p>
        <h3 style={h}>Labor{tk.laborHours ? ` - ${formatHoursWords(tk.laborHours, { compact: true })}` : ''}</h3>
        {labor.length === 0 ? <div style={quiet}>No labor on this ticket.</div>
          : labor.map((l, i) => <div key={`${l.email || l.name}:${i}`} style={line}><span>{l.name || 'Crew'}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatHoursWords(Number(l.hours) || 0, { compact: true })}</span></div>)}
        {tk.laborFromPunches && <div style={{ ...quiet, marginTop: 4 }}>The hours came from the Time Clock.</div>}
        <h3 style={h}>Materials</h3>
        {materials.length === 0 ? <div style={quiet}>No materials on this ticket.</div>
          : materials.map((m, i) => <div key={`${m.description}:${i}`} style={line}><span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{m.description}</span><span style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{[m.quantity ?? '', m.unit || ''].filter((x) => x !== '').join(' ')}</span></div>)}
        <h3 style={h}>Photos</h3>
        {photos.length === 0 ? <div style={quiet}>No photos on this ticket.</div> : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 8 }}>
            {photos.map((u, i) => (
              <a key={u} href={u} target="_blank" rel="noreferrer" style={{ display: 'block', aspectRatio: '1 / 1', borderRadius: 8, overflow: 'hidden', background: 'var(--mist, #eef1f5)' }}>
                <img src={u} alt={`Photo ${i + 1} of ${tk.number}`} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
              </a>
            ))}
          </div>
        )}
        <h3 style={h}>Signature</h3>
        {tk.signatureUrl ? (
          <div>
            <img src={tk.signatureUrl} alt={`Signature of ${tk.signedName}`} style={{ height: 64, maxWidth: '100%', background: '#fff', borderRadius: 4 }} />
            <div style={quiet}>{[tk.signedName ? `Signed by ${tk.signedName}` : '', tk.signedAt ? formatDateTime(tk.signedAt, '') : ''].filter(Boolean).join(' · ')}</div>
          </div>
        ) : <div style={quiet}>Not signed.</div>}
        {canVoid && !['void', 'priced'].includes(tk.status) && (
          <div style={{ marginTop: 28, paddingTop: 14, borderTop: '1px solid var(--border-color)', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ ...quiet, flex: '1 1 240px' }}>Sent by mistake - the wrong job, or twice? Void it. It stays on the job&apos;s record and cannot be brought back.</span>
            <HoldButton label="Void Ticket" ariaLabel={`Void ${tk.number}`} doneLabel="Voided" icon={X} holdMs={HOLD_RECORD_MS} size="sm"
              onConfirm={() => api.voidFieldTicket(tk.id).then(onVoided)} fallbackMessage={`Void ${tk.number}? It cannot be brought back.`} />
          </div>
        )}
      </div>
    </Modal>
  );
}

function COCard({ co, data, me, onChanged, onEdit, canPrice }) {
  const [error, setError] = useState('');
  const st = CO_STATUS[co.status] || CO_STATUS.draft;
  // Each button carries its own answer (ui/LoadingButton): the work, then the list read again.
  const act = (fn) => async () => {
    setError('');
    let out;
    try { out = await fn(); } catch (e) { setError(e.message || 'Could not do that.'); throw e; }
    if (out === false) return false;
    onChanged();
    return true;
  };
  const sub = isSub(co);
  const named = !!co.approverEmail;
  const mineToApprove = named && co.approverEmail === me;
  const isApprover = mineToApprove && co.status === 'awaiting_approval';
  // With a sub there is no signer: it is approved - by the person named (from Draft, or once it was
  // sent to them), or by a job manager straight from Draft when nobody is named. Named and not me:
  // Send for Approval tells them (their bell and their Approvals); it makes no envelope.
  // Over the company's limit and nobody named: neither sent nor approved until someone is (12/29/2026).
  const waitsForName = canPrice && co.overLimit && !named && co.status === 'draft';
  const subApprove = sub && canPrice && !waitsForName && (named ? mineToApprove && ['draft', 'awaiting_approval'].includes(co.status) : co.status === 'draft');
  const ticket = (data.fieldTickets || []).find((t) => t.id === co.fieldTicketId);
  const sendBack = async () => {
    const note = await dialog.prompt('What should change before it is sent again?', { title: 'Send Back', confirmText: 'Send Back', required: true });
    if (!note) return false;                       // Cancel is not a failure: nothing was sent and nothing is said
    return api.sendBackChangeOrder(co.id, note);
  };
  return (
    <div data-change-order={co.id} style={{ ...LINE, padding: '13px 0', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <b style={{ fontSize: 15 }}>{co.number} {co.title}</b>
        <StatusLabel size="sm" label={sub && settled(co) ? 'Approved' : st.label} color={st.color} />
        <span style={{ flex: 1 }} />
        <b style={{ fontVariantNumeric: 'tabular-nums' }}>{money(co.amount)}</b>
      </div>
      <div style={quiet}>
        {[co.reasonLabel, days(co.scheduleImpactDays), sub ? `With ${co.vendorName || 'a sub'}` : co.signerName ? `Signer ${co.signerName}` : 'No signer yet',
          co.approverName ? `Approver ${co.approverName}` : '', co.overLimit ? 'Over the limit' : '', co.costCode ? `Budget line ${co.costCode}` : '', ticket ? `From ${ticket.number}` : ''].filter(Boolean).join(' · ')}
      </div>
      {sub && settled(co) && (
        <div style={quiet} data-co-sub-applied="">Approved{co.approvedAt ? ` ${formatDateTime(co.approvedAt, '')}` : ''}: {co.vendorName ? `${co.vendorName}'s` : 'the'} commitment {co.amount < 0 ? 'fell' : 'rose'} by {money(Math.abs(co.amount))}.</div>
      )}
      {!sub && co.status === 'signed' && (
        <div style={quiet}>Signed {formatDateTime(co.signedAt, '')}{co.appliedAt || co.contractAfter ? `: contract ${money(co.contractBefore)} to ${money(co.contractAfter)}` : '. No contract value is set on this job, so nothing was added to it'}
          {co.finishBefore && co.finishAfter !== co.finishBefore ? `, target finish ${formatDate(co.finishBefore, '')} to ${formatDate(co.finishAfter, '')}` : ''}
          {/* The signed copy is Nexus Sign's (12/05/2026): its own screen and its own gates decide who opens it. */}
          {canPrice && co.esignRequestId && <>{'. '}<a href={`/files/documents-esign-requests?request=${encodeURIComponent(co.esignRequestId)}`} data-co-signed-copy style={{ color: 'hsl(var(--color-blue))' }}>Open the Signed Copy</a></>}
        </div>
      )}
      {co.declineReason && ['declined', 'draft'].includes(co.status) && <div style={quiet}>{co.status === 'draft' && !co.declinedAt ? 'Sent back' : 'Declined'}: {co.declineReason}</div>}
      {waitsForName && <div data-needs-approver="" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>Over the company&apos;s limit. Edit it and pick who approves it.</div>}
      {error && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</div>}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {canPrice && co.status === 'draft' && <button className="secondary-btn" style={small} onClick={() => onEdit(co)}>Edit</button>}
        {canPrice && co.status === 'draft' && !subApprove && !waitsForName && (
          <LoadingButton style={small} icon={<Send size={13} />} busyLabel="Sending…" doneLabel="Sent" onClick={act(() => api.sendChangeOrder(co.id))}>
            {sub || (named && !co.approvedAt) ? 'Send for Approval' : 'Send for Signature'}
          </LoadingButton>
        )}
        {((isApprover && !sub) || subApprove) && (
          <LoadingButton style={small} icon={<Check size={13} />} busyLabel="Approving…" doneLabel="Approved" onClick={act(() => api.approveChangeOrder(co.id))}>Approve</LoadingButton>
        )}
        {isApprover && (
          <LoadingButton className="secondary-btn" style={small} icon={<Undo2 size={13} />} busyLabel="Sending Back…" doneLabel="Sent Back" onClick={act(sendBack)}>Send Back</LoadingButton>
        )}
        {canPrice && co.status === 'declined' && (
          <LoadingButton className="secondary-btn" style={small} icon={<Undo2 size={13} />} busyLabel="Opening…" doneLabel="Opened"
            onClick={act(async () => onEdit(await api.redraftChangeOrder(co.id)))}>Change and Send Again</LoadingButton>
        )}
        {canPrice && (sub ? SUB_VOID : ['draft', 'awaiting_approval', 'sent', 'declined']).includes(co.status) && (
          <HoldButton label="Void" doneLabel="Voided" icon={X} holdMs={HOLD_RECORD_MS} size="sm"
            onConfirm={() => api.voidChangeOrder(co.id, 'voided by the job manager').then(onChanged)}
            fallbackMessage={sub ? `Void ${co.number}? What it added to the commitment is taken back.` : `Void ${co.number}? An open signing request is voided too.`} />
        )}
      </div>
    </div>
  );
}

export default function ChangesTab({ project, money: jobMoney = null, onChanged, onEdit }) {
  const { myEmail } = useRole();
  const me = String(myEmail || '').toLowerCase();
  const { data, error, reload } = useLoad(() => loadChanges(project.id), project.id);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [coOpen, setCoOpen] = useState(null);     // { from } | { co } | {}
  const [seeing, setSeeing] = useState('');       // the field ticket that is open
  const tickets = data?.fieldTickets || [];
  const cos = useMemo(() => data?.changeOrders || [], [data]);
  // The job's live commitments, for a change with a sub (the Money read the page already holds).
  const commitments = useMemo(() => (jobMoney?.data?.commitments?.rows || []).filter((c) => c.status === 'active'), [jobMoney]);
  // The job's budget lines a change can land on: the ones with a cost code, never the carried line.
  const lines = useMemo(() => (jobMoney?.data?.budgetLines?.rows || []).filter((b) => b.code && !b.carried), [jobMoney]);
  // What is on this tab moved: the list, and with it Money and the job's own line.
  const changed = () => { reload(); onChanged?.(); };

  if (error) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <SkeletonBlocks count={3} height={80} borderRadius={12} />;
  const open = seeing ? tickets.find((t) => t.id === seeing) : null;

  return (
    <div>
      {data.canPrice && data.totals && (
        <p data-contract-line="" style={{ ...quiet, margin: '0 0 28px', maxWidth: 820 }}>
          {contractWords(data)}
          {!data.contractValue && onEdit && <>{' '}<button type="button" className="cj-link" onClick={onEdit}>Set It on Edit Job</button></>}
        </p>
      )}

      <section style={CARD} aria-label="Field Tickets">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
          <h3 style={{ fontSize: 18, margin: 0 }}>Field Tickets</h3>
          <span style={{ flex: 1 }} />
          <NewButton items={[...(data.canWrite ? [{ key: 'ticket', label: 'Field Ticket', hint: 'Extra work, signed by the customer on site' }] : []), ...(data.canPrice ? [{ key: 'co', label: 'Change Order', hint: 'Priced - signed by the client, or approved with a sub' }] : [])]}
            onPick={(k) => (k === 'co' ? setCoOpen({}) : setTicketOpen(true))} />
        </div>
        <p style={{ ...quiet, margin: '0 0 12px' }}>Extra work, signed by the customer on site. Quantities only - a manager prices it as a change order.</p>
        {tickets.length === 0 ? <Empty icon={FileSignature} title="No field tickets" hint="When the customer asks for extra work, write it up here and have them sign on the phone." /> : (
          <div>
            {tickets.map((tk) => {
              const st = TICKET_STATUS[tk.status] || TICKET_STATUS.open;
              const materials = tk.materials || [];
              const photos = tk.photoUrls || [];
              return (
                <div key={tk.id} data-field-ticket={tk.id} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '12px 0', ...LINE }}>
                  <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                    <button type="button" className="cj-link" data-ticket-open={tk.id} onClick={() => setSeeing(tk.id)}
                      style={{ fontSize: 15, color: 'var(--text-primary)' }}>{tk.number} · {formatDate(tk.workDate, tk.workDate)}</button>
                    <div style={{ ...quiet, overflowWrap: 'anywhere' }}>{tk.description}</div>
                    <div style={quiet}>{[tk.laborHours ? `${formatHoursWords(tk.laborHours, { compact: true })} labor` : '', materials.length ? `${materials.length} material${materials.length === 1 ? '' : 's'}` : '',
                      photos.length ? `${photos.length} photo${photos.length === 1 ? '' : 's'}` : '', tk.signedName ? `Signed by ${tk.signedName}` : ''].filter(Boolean).join(' · ')}</div>
                  </div>
                  {tk.signatureUrl && <img src={tk.signatureUrl} alt={`Signature of ${tk.signedName}`} style={{ height: 34, background: '#fff', borderRadius: 4, border: '1px solid var(--border-color)' }} />}
                  <StatusLabel size="sm" label={st.label} color={st.color} />
                  {data.canPrice && tk.status === 'signed' && (
                    <button className="secondary-btn" style={small} onClick={() => setCoOpen({ from: tk })}>Price It</button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {data.canPrice && (
        <section style={CARD} aria-label="Change Orders">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <h3 style={{ fontSize: 18, margin: 0 }}>Change Orders</h3>
          </div>
          {cos.length === 0 ? <Empty icon={FileSignature} title="No change orders" hint="Price a signed field ticket, or write a change order from scratch. The client signs theirs in Nexus Sign; one with a sub is approved here." /> : (
            <div>
              {cos.map((co) => <COCard key={co.id} co={co} data={data} me={me} canPrice={data.canPrice} onChanged={changed} onEdit={(c) => setCoOpen({ co: c })} />)}
            </div>
          )}
        </section>
      )}

      {ticketOpen && <FieldTicketSheet project={project} today={data.today} onClose={() => setTicketOpen(false)} onSent={() => { setTicketOpen(false); changed(); }} />}
      {open && <TicketSheet tk={open} canVoid={!!data.canPrice} onClose={() => setSeeing('')} onVoided={() => { setSeeing(''); changed(); }} />}
      {coOpen && <COSheet project={project} data={data} from={coOpen.from} co={coOpen.co} commitments={commitments} lines={lines} onClose={() => setCoOpen(null)} onSaved={() => { setCoOpen(null); changed(); }} />}
    </div>
  );
}
