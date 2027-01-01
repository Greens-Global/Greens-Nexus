// Heavy dashboard widgets ported from the old Overview / Team Analytics screens
// (Dashboard.jsx portfolio + ManagerDashboard tabs). Lazy-loaded by widgets.jsx
// so TimeAdmin & co. stay out of the main bundle.
import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import { useMsal } from '@azure/msal-react';
import { CheckCircle, XCircle, ChevronDown, Package, Mail, Filter, AlertCircle, CakeSlice, PartyPopper } from 'lucide-react';
import { isOwnRequest } from '../lib/ownRequest';
import { useRequisitions }  from '../contexts/RequisitionContext';
import { useInventory }     from '../contexts/InventoryContext';
import { useNotifications } from '../contexts/NotificationContext';
import { useRole }          from '../contexts/RoleContext';
import { api }              from '../api';
import TimeAdmin            from '../components/TimeAdmin';
import { navigate }         from './widgets.jsx';
import { formatDateTime, formatDate, formatMonthDay } from '../lib/datetime';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import { useIsMobile }      from '../lib/useIsMobile';
import LoadingButton from '../ui/LoadingButton';
import { WidgetSkeleton, MoreRow, WidgetError } from './listParts.jsx';
import { AvatarName } from '../tasks/components';
import PhoneAgenda from './PhoneAgenda.jsx';
import { eventsByDay, byStart } from './agendaModel';

// The Items handover sheet (the handover photo, then the handover; lazy so the
// dashboard does not load the Items module) - Items redesign, 11/02/2026.
const HandOverSheet = lazy(() => import('../inventory/checkout/HandOverSheet'));

const Card = ({ title, sub, action, children }) => (
  <div className="dash-card" style={{ height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }}>
    {(title || action) && (
      <div className="dash-card-head" style={{ marginBottom: 12 }}>
        <div>
          {title && <div className="dash-card-title">{title}</div>}
          {sub && <div className="dash-card-sub">{sub}</div>}
        </div>
        {action}
      </div>
    )}
    <div className="dash-scroll" style={{ flex: 1, minHeight: 0 }}>{children}</div>
  </div>
);

const fmtDate = (iso) => formatDateTime(iso, '-');

// A Who Has What row: the whole row opens Item Management; hairline between.
const whwRow = { display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', padding: '10px 6px', minWidth: 0 };

// ── Pending approvals (REAL - ported from ManagerDashboard "Pending Actions") ──
// Each kind is a heading over its rows; an empty kind says so in one quiet
// line (Neil, 11/17/2026: no uppercase eyebrows, no dashed box per section).
const approvalHead = { fontSize: 13, fontWeight: 700, color: 'var(--ink)', margin: '2px 0 6px' };
const approvalNone = { fontSize: 13, color: 'var(--muted)', padding: '2px 0' };

// Approving names the person who does the next step: who buys it, who hands it
// over. `onConfirm(person)` returns the save's promise. `failed` is the panel's:
// the row leaves the list while its save is out, and comes back when refused.
function PickPerson({ question, what, people, state, value, failed, onPick, onCancel, onConfirm, btnStyle }) {
  const chosen = people.find(p => p.email === value);
  const problem = failed || (state === 'error' ? `Couldn't load the people who can ${what} - reload and try again.`
    : state === 'ok' && people.length === 0 ? 'Nobody holds the allocator role yet - give it to someone in Roles & Access first.' : '');
  return (
    <>
      <p style={{ fontSize: 13, marginBottom: 7, color: 'hsl(var(--color-green))', fontWeight: 600 }}>{question}</p>
      <select className="form-input" aria-label={question} style={{ width: '100%', maxWidth: 280, fontSize: 13 }}
        value={value} onChange={e => onPick(e.target.value)} autoFocus>
        <option value="">Select a person…</option>
        {people.map(a => <option key={a.email} value={a.email}>{a.name}</option>)}
      </select>
      {/* An empty list used to leave Confirm Approval disabled with nothing
          saying why. */}
      {problem && (
        <div role="alert" style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'hsl(var(--color-red))' }}>
          <AlertCircle size={12} style={{ flexShrink: 0 }} /> {problem}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
        <button type="button" className="secondary-btn" style={btnStyle} onClick={onCancel}>Cancel</button>
        <LoadingButton style={{ ...btnStyle, background: 'hsl(var(--color-green-solid))' }} disabled={!chosen}
          busyLabel="Approving…" doneLabel="Approved" onClick={() => (chosen ? onConfirm(chosen) : false)}>Confirm Approval</LoadingButton>
      </div>
    </>
  );
}

export function ApprovalsPanel({ phone = false }) {
  const { accounts } = useMsal();
  const myName = accounts[0]?.name ?? 'Manager';
  const { can, myEmail } = useRole();
  const { requisitions, approveRequisition, rejectRequisition } = useRequisitions();
  const { requests: invRequests, approveRequest: approveInvReq, rejectRequest: rejectInvReq } = useInventory();

  const [rejectingId,     setRejectingId]     = useState(null);
  const [rejectReason,    setRejectReason]    = useState('');
  const [expandedReq,     setExpandedReq]     = useState(null);
  const [rejectingInvId,  setRejectingInvId]  = useState(null);
  const [rejectInvReason, setRejectInvReason] = useState('');
  const [approvingInvId,  setApprovingInvId]  = useState(null);
  const [pickedAllocator, setPickedAllocator] = useState('');
  const [approvingReqId,  setApprovingReqId]  = useState(null);
  const [pickedBuyer,     setPickedBuyer]     = useState('');
  const [failed,          setFailed]          = useState(null);   // { id, text } of an approval the server refused
  const [allocators,      setAllocators]      = useState([]);
  const [allocatorsState, setAllocatorsState] = useState('loading');   // 'loading' | 'ok' | 'error'

  useEffect(() => {
    if (!can('manager')) return;
    api.getInventoryAllocators()
      .then(list => { setAllocators(list || []); setAllocatorsState('ok'); })
      .catch(() => setAllocatorsState('error'));
  }, [can]);
  // Phone: 36px buttons (the desktop 5px/12px pill was ~28px tall).
  const actBtn = { padding: phone ? '8px 14px' : '5px 12px', fontSize: 13, ...(phone ? { minHeight: 36 } : null) };

  const pendingReqs    = requisitions.filter(r => r.status === 'pending_manager' && !isOwnRequest(r, myEmail));
  const pendingInvReqs = invRequests.filter(r => r.status === 'pending');

  // The allocator's "Hand over" bell entry is written by the server
  // (items.py update_checkout) - never post a second one from here.
  const refused = (id) => (e) => { setFailed({ id, text: e?.message || 'Could not approve. Try again.' }); throw e; };
  const closeInv = () => { setApprovingInvId(null); setPickedAllocator(''); setFailed(null); };
  const handleApproveInv = (req, who) => approveInvReq(req.id, myName, who.email, who.name).then(closeInv, refused(req.id));
  // A purchase needs its buyer, as in Workday > Purchase Requests: approved
  // with nobody picked, no "Purchase to Fulfill" notice goes to anyone.
  const closeReq = () => { setApprovingReqId(null); setPickedBuyer(''); setFailed(null); };
  const handleApproveReq = (req, who) => approveRequisition(req.id, myName, { email: who.email, name: who.name }).then(closeReq, refused(req.id));

  const total = pendingReqs.length + pendingInvReqs.length;

  return (
    <Card title="Pending Approvals" sub="Purchase requisitions and inventory requests awaiting you"
      action={total > 0 && <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{total} Pending</span>}>

      {/* Purchase requisitions */}
      <div style={approvalHead}>Purchase Requisitions</div>
      {pendingReqs.length === 0 ? (
        <div style={{ ...approvalNone, marginBottom: 16 }}>None awaiting approval.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
          {pendingReqs.map(req => (
            <div key={req.id} style={{ border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', background: 'var(--paper)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 13px', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--muted)', background: 'var(--mist)', padding: '2px 6px', borderRadius: 4 }}>{req.id}</span>
                    <strong style={{ fontSize: 15 }}>{req.item}</strong>
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>× {req.quantity}</span>
                  </div>
                  <div style={{ marginTop: 4, fontSize: 13, color: 'var(--muted)', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><strong>By:</strong> <AvatarName email={req.employeeEmail} name={req.employeeName} size={20} /></span>
                    <span><strong>Dept:</strong> {req.employeeDept}</span>
                    <span><strong>Submitted:</strong> {fmtDate(req.createdAt)}</span>
                  </div>
                </div>
                <button onClick={() => setExpandedReq(expandedReq === req.id ? null : req.id)}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', padding: 4, display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                  Reason <ChevronDown size={13} style={{ transform: expandedReq === req.id ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
                </button>
                {rejectingId !== req.id && approvingReqId !== req.id && (
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button className="primary-btn" style={{ ...actBtn, background: 'hsl(var(--color-green-solid))' }}
                      onClick={() => { closeReq(); setApprovingReqId(req.id); }}>
                      <CheckCircle size={13} /> Approve
                    </button>
                    <button className="secondary-btn" style={{ ...actBtn, color: 'hsl(var(--color-red))', borderColor: 'hsl(var(--color-red))' }}
                      onClick={() => { setRejectingId(req.id); setRejectReason(''); }}>
                      <XCircle size={13} /> Reject
                    </button>
                  </div>
                )}
              </div>
              {expandedReq === req.id && (
                <div style={{ borderTop: '1px solid var(--line)', padding: '9px 13px', background: 'var(--mist)', fontSize: 13, color: 'var(--muted)' }}>
                  <strong>Reason:</strong> {req.reason || '-'}
                </div>
              )}
              {approvingReqId === req.id && (
                <div style={{ borderTop: '1px solid var(--line)', padding: '10px 13px', background: 'hsla(var(--color-green),0.04)' }}>
                  <PickPerson question="Who should purchase and fulfill this?" what="purchase items"
                    people={allocators} state={allocatorsState} value={pickedBuyer} failed={failed?.id === req.id ? failed.text : ''} onPick={setPickedBuyer} btnStyle={actBtn}
                    onCancel={closeReq} onConfirm={(who) => handleApproveReq(req, who)} />
                </div>
              )}
              {rejectingId === req.id && (
                <div style={{ borderTop: '1px solid var(--line)', padding: '10px 13px', background: 'hsla(0,80%,50%,0.04)' }}>
                  <p style={{ fontSize: 13, marginBottom: 7, color: 'hsl(var(--color-red))', fontWeight: 600 }}>Enter rejection reason:</p>
                  <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontSize: 13 }}
                    placeholder="Explain why this request is being rejected..."
                    value={rejectReason} onChange={e => setRejectReason(e.target.value)} autoFocus />
                  <div style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
                    <button className="secondary-btn" style={actBtn}
                      onClick={() => { setRejectingId(null); setRejectReason(''); }}>Cancel</button>
                    <button className="primary-btn" style={{ ...actBtn, background: 'hsl(var(--color-red-solid))' }}
                      onClick={() => { if (rejectReason.trim()) { rejectRequisition(req.id, myName, rejectReason.trim()); setRejectingId(null); setRejectReason(''); } }}
                      disabled={!rejectReason.trim()}>Confirm Reject</button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Inventory requests */}
      <div style={approvalHead}>Inventory Requests</div>
      {pendingInvReqs.length === 0 ? (
        <div style={approvalNone}>None awaiting approval.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {pendingInvReqs.map(req => (
            <div key={req.id} style={{ border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', background: 'var(--paper)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 13px', flexWrap: 'wrap' }}>
                <div style={{ width: 30, height: 30, borderRadius: 8, background: 'hsla(var(--color-blue),0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Package size={15} color="hsl(var(--color-blue))" />
                </div>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--muted)', background: 'var(--mist)', padding: '2px 6px', borderRadius: 4 }}>{req.id}</span>
                    <strong style={{ fontSize: 15 }}>{req.itemName}</strong>
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>× {req.quantity} · {req.days}d</span>
                  </div>
                  <div style={{ marginTop: 4, fontSize: 13, color: 'var(--muted)', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><strong>By:</strong> <AvatarName email={req.requestedByEmail} name={req.requestedBy} size={20} /></span>
                    <span><strong>Dept:</strong> {req.department}</span>
                    <span><strong>Reason:</strong> {req.reason}</span>
                  </div>
                </div>
                {rejectingInvId !== req.id && approvingInvId !== req.id && (
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button className="primary-btn" style={{ ...actBtn, background: 'hsl(var(--color-green-solid))' }}
                      onClick={() => { closeInv(); setApprovingInvId(req.id); }}>
                      <CheckCircle size={13} /> Approve
                    </button>
                    <button className="secondary-btn" style={{ ...actBtn, color: 'hsl(var(--color-red))', borderColor: 'hsl(var(--color-red))' }}
                      onClick={() => { setRejectingInvId(req.id); setRejectInvReason(''); }}>
                      <XCircle size={13} /> Reject
                    </button>
                  </div>
                )}
              </div>
              {approvingInvId === req.id && (
                <div style={{ borderTop: '1px solid var(--line)', padding: '10px 13px', background: 'hsla(var(--color-green),0.04)' }}>
                  <PickPerson question={`Who should hand this item over to ${req.requestedBy}?`} what="hand items over"
                    people={allocators} state={allocatorsState} value={pickedAllocator} failed={failed?.id === req.id ? failed.text : ''} onPick={setPickedAllocator} btnStyle={actBtn}
                    onCancel={closeInv} onConfirm={(who) => handleApproveInv(req, who)} />
                </div>
              )}
              {rejectingInvId === req.id && (
                <div style={{ borderTop: '1px solid var(--line)', padding: '10px 13px', background: 'hsla(0,80%,50%,0.04)' }}>
                  <p style={{ fontSize: 13, marginBottom: 7, color: 'hsl(var(--color-red))', fontWeight: 600 }}>Enter rejection reason:</p>
                  <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontSize: 13 }}
                    placeholder="Explain why this request is being rejected..."
                    value={rejectInvReason} onChange={e => setRejectInvReason(e.target.value)} autoFocus />
                  <div style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
                    <button className="secondary-btn" style={actBtn} onClick={() => setRejectingInvId(null)}>Cancel</button>
                    <button className="primary-btn" style={{ ...actBtn, background: 'hsl(var(--color-red-solid))' }}
                      onClick={() => { rejectInvReq(req.id, myName, rejectInvReason); setRejectingInvId(null); setRejectInvReason(''); }}
                      disabled={!rejectInvReason.trim()}>Confirm Reject</button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ── Who has what (REAL - ported from ManagerDashboard) ────────────────────────
export function WhoHasWhatPanel({ phone = false }) {
  // The acting identity (Act As shows the other person's queue), never MSAL's.
  const { can, myEmail: roleEmail } = useRole();
  const myEmail = (roleEmail || '').toLowerCase();
  const { requisitions, hwAssets } = useRequisitions();
  const { requests: invRequests } = useInventory();
  const { sendOverdueAlert } = useNotifications();

  const [dept,        setDept]        = useState('All');
  const [alerts,      setAlerts]      = useState({});     // row key -> 'sending' | 'sent' | 'failed'
  const [handOver,    setHandOver]    = useState(null);   // the checkout id being handed over

  // The LOCAL day (Oct 14): toISOString() is UTC, so after ~5 PM Pacific
  // "today" was already tomorrow and an item due today showed as overdue.
  // Overdue means the due DAY has passed - the same rule the employee's own
  // Due Back Soon tile uses ("Due today" until the day is over).
  const todayStr = agendaDay(new Date());

  const pendingAlloc = invRequests
    .filter(r => r.status === 'approved' &&
      (can('manager') || (r.assignedAllocatorEmail || '').toLowerCase() === myEmail))
    .map(r => ({
      key: r.id, employee: r.requestedBy, employeeEmail: r.requestedByEmail ?? '',
      raisedBy: r.raisedBy, item: r.itemName, dept: r.department, reqId: r.id,
      approvedAt: r.resolvedAt, approvedBy: r.resolvedBy,
      assignedTo: r.assignedAllocatorName || '',
      assignedToEmail: (r.assignedAllocatorEmail || '').toLowerCase(),
    }));

  const tempItems = invRequests
    .filter(r => r.status === 'allocated')
    .map(r => {
      // The server's due date (the borrower's zone, from the handover - item_due.py).
      const startDate = r.handedOverAt ?? r.allocatedAt ?? r.createdAt;
      const due = r.dueDate || agendaDay(new Date(new Date(startDate).getTime() + (r.days || 1) * 86400000));
      return {
        key: r.id, employee: r.requestedBy, email: r.requestedByEmail || '', raisedBy: r.raisedBy, item: r.itemName,
        dept: r.department, type: 'Temporary', since: startDate,
        dueDate: due, isOverdue: due < todayStr, reqId: r.id,
      };
    });

  const permItems = hwAssets
    .filter(a => a.status === 'Checked Out' && a.assignedTo && a.assignedTo !== 'Unassigned')
    .map(a => {
      const linkedReq = requisitions.find(r => r.assetId === a.id && r.status === 'asset_allocated');
      const isOverdue = linkedReq?.expectedReturnDate && linkedReq.expectedReturnDate < todayStr;
      return {
        key: a.id, employee: a.assignedTo, email: linkedReq?.employeeEmail || '', item: a.name, dept: a.dept, type: 'Permanent',
        since: a.lastUpdated, dueDate: linkedReq?.expectedReturnDate ?? '-', isOverdue: !!isOverdue, reqId: a.id,
      };
    });

  const all = [...tempItems, ...permItems];
  const DEPTS = ['All', 'IT', 'Construction', 'Operations', 'Accounting'];
  const filtered = dept === 'All' ? all
    : all.filter(i => i.dept === dept || i.dept?.toLowerCase().includes(dept.toLowerCase()));
  const overdueCount = all.filter(i => i.isOverdue).length;

  // Hand Over opens the Items handover sheet: the photo is evidence, and the
  // server's answer (a refusal included) shows on the sheet, never swallowed.
  function handleAllocate(row) { setHandOver(row.reqId); }

  // "Alert Sent" only once the server has it.
  function sendAlert(row) {
    const say = (v) => setAlerts(p => ({ ...p, [row.key]: v }));
    say('sending');
    sendOverdueAlert(row.reqId, row.email, row.item).then(() => say('sent'), () => say('failed'));
  }

  return (
    <Card title={`Who Has What${overdueCount ? ` - ⚠ ${overdueCount} Overdue` : ''}`}
      sub="Everything currently checked out, permanent and temporary"
      action={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Filter size={13} style={{ color: 'var(--muted)' }} />
          <select value={dept} onChange={e => setDept(e.target.value)} className="form-input"
            // The right padding is the chevron's room (select.form-input draws
            // it there); a plain 8px put the arrow on top of "All".
            style={{ width: 'auto', padding: phone ? '7px 32px 7px 10px' : '5px 30px 5px 8px', fontSize: /* type-ok: iOS zooms a field under 16px */ phone ? 16 : 13, height: 'auto', minHeight: phone ? 36 : undefined }}>
            {DEPTS.map(d => <option key={d}>{d}</option>)}
          </select>
        </span>
      }>

      {/* Rows, not boxes (Neil, 11/17/2026: no rectangles): a hairline
          between rows, the kind and the state as plain colored words in the
          row's own line. On a phone the action sits at the row's end. */}
      {pendingAlloc.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', marginBottom: 2 }}>
            Pending Allocation - {pendingAlloc.length}
          </div>
          {pendingAlloc.map((row, k) => (
            <div key={row.key} onClick={() => navigate('inventory', 'checkouts')} title="Open in Item Management"
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--mist)'; }} onMouseLeave={e => { e.currentTarget.style.background = ''; }}
              style={{ ...whwRow, borderTop: k ? '1px solid var(--line)' : 'none' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13 }}><strong>{row.employee}</strong><span style={{ color: 'var(--muted)' }}> - {row.item}</span></div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  {row.assignedTo ? <>Assigned to {row.assignedToEmail === myEmail ? 'you' : row.assignedTo}</> : 'Unassigned'}
                  {row.approvedAt && <> · approved {formatMonthDay(row.approvedAt)}</>}
                </div>
              </div>
              <button className="primary-btn" onClick={(e) => { e.stopPropagation(); handleAllocate(row); }}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0, padding: phone ? '9px 13px' : '5px 11px', minHeight: phone ? 36 : undefined, fontSize: 12, fontWeight: 600 }}>
                <CheckCircle size={12} /> Hand Over
              </button>
            </div>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 'var(--dash-empty-pad, 28px 0)', color: 'var(--muted)', fontSize: 13 }}>
          No assets currently checked out{dept !== 'All' ? ` for ${dept}` : ''}.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {filtered.map((row, k) => (
            <div key={row.key} onClick={() => navigate('inventory', 'checkouts')} title="Open in Item Management"
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--mist)'; }} onMouseLeave={e => { e.currentTarget.style.background = ''; }}
              style={{ ...whwRow, borderTop: k ? '1px solid var(--line)' : 'none' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13 }}>
                  <strong>{row.employee}</strong>
                  <span style={{ color: 'var(--muted)' }}> - {row.item}</span>
                  {row.raisedBy && row.raisedBy !== row.employee && (
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}> (via {row.raisedBy})</span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  <span style={{ fontWeight: 600, color: row.type === 'Temporary' ? 'hsl(var(--color-blue))' : 'hsl(var(--color-purple))' }}>{row.type}</span>
                  {row.dept && <> · {row.dept}</>} · since {formatMonthDay(row.since, '-')}
                  {/* A permanent item with no return date has no due part. */}
                  {row.dueDate && row.dueDate !== '-' && (
                    <> · <span style={{ fontWeight: row.isOverdue ? 700 : 500, color: row.isOverdue ? 'hsl(var(--color-red))' : 'var(--muted)' }}>
                      {row.isOverdue ? 'Overdue - due ' : 'due '}{formatDate(row.dueDate, '-')}
                    </span></>
                  )}
                </div>
              </div>
              {row.isOverdue && row.email && (alerts[row.key] === 'sent' ? (
                <span style={{ fontSize: 12, color: 'hsl(var(--color-green))', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                  <CheckCircle size={12} /> Alert Sent
                </span>
              ) : (
                <button type="button" className="secondary-btn" disabled={alerts[row.key] === 'sending'} onClick={(e) => { e.stopPropagation(); sendAlert(row); }}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0, padding: phone ? '9px 13px' : '4px 10px', minHeight: phone ? 36 : undefined, fontSize: 12, fontWeight: 600 }}>
                  <Mail size={12} /> {alerts[row.key] === 'failed' ? 'Not Sent - Try Again' : 'Send Alert'}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
      {handOver && (
        <Suspense fallback={null}>
          <HandOverSheet checkoutId={handOver} onClose={() => setHandOver(null)} />
        </Suspense>
      )}
    </Card>
  );
}

// ── Team time (REAL - TimeAdmin, scoped server-side to direct reports) ────────
export function TeamTimePanel() {
  const [tmsg, setTmsg] = useState(null);
  // One timer at a time: a second toast within 5s used to be wiped early by
  // the first one's timer.
  const tTimer = useRef(null);
  useEffect(() => () => clearTimeout(tTimer.current), []);
  const toast = (ok, t, ms) => { clearTimeout(tTimer.current); setTmsg({ ok, t }); tTimer.current = setTimeout(() => setTmsg(null), ms); };
  return (
    <Card title="Team Time" sub="Your direct reports' punches, approvals and time off - HR sees the whole company under HR → Time">
      {tmsg && (
        <div style={{ padding: '9px 14px', borderRadius: 10, marginBottom: 12, fontSize: 13, fontWeight: 600,
          background: tmsg.ok ? 'hsla(var(--color-green),0.1)' : 'rgba(220,38,38,0.08)',
          color: tmsg.ok ? 'hsl(var(--color-green))' : 'var(--dk-red-ink, #b91c1c)' }}>{tmsg.t}</div>
      )}
      <TimeAdmin
        toastOk={(t) => toast(true, t, 5000)}
        toastErr={(t) => toast(false, t, 6000)} />
    </Card>
  );
}

// ── My Agenda - the signed-in user's Outlook calendar (M365 staff only) ──────
// The backend reads the caller's own mailbox with the app Graph credential and
// answers {available:false} for guests/external people (no mailbox in the
// tenant) or while consent is missing - the card then explains itself quietly
// instead of erroring. Times arrive already in the tz we pass, so no
// client-side conversion happens here.
const AGENDA_REFRESH_MS = 5 * 60_000;
const agendaDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const agendaTime = (s) => {
  const m = /T(\d{2}):(\d{2})/.exec(s || '');
  if (!m) return '';
  const h = +m[1];
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
};

// ── Calendar + My Agenda, merged - one widget instead of two side-by-side
// cards that never agreed with each other (Pranshu, Sep 4: "both the widget
// gets merged in single... My Agenda should be synchronized with calendar so
// we have the correct data"). Both panes now read the SAME fetch of the SAME
// /dashboards/agenda endpoint (Outlook/Teams via Graph, see AgendaPanel's old
// docstring) for the whole visible month - there is no second, independently-
// timed request to drift out of sync with the grid's dots. The month grid
// (left) picks a day; the agenda list (right) is just that day's slice of the
// one fetch, defaulting to today. flex-wrap lets the two panes sit side by
// side in a wide placement (the default) and stack in a narrow one, so the
// same component reads right at both sizes.
const MONTH_WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function addDays(d, n) { const r = new Date(d); r.setDate(r.getDate() + n); return r; }
function addMonths(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1); }

// MM-DD, independent of year - a birthday repeats every year, so the lookup
// key deliberately drops it (Pranshu, Sep 4: "add birthday as an event of
// all the employees in NEXUS... helps us prepare any celebration prior").
const monthDay = (m, d) => `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// Sep 22, Pranshu: "it should show in calendar Company Holiday and in
// bracket either its mandatory or optional" - so an employee glancing at the
// agenda knows without opening Settings whether it's a given day off or one
// they'd need to request.
const HOLIDAY_TYPE_LABEL = { mandatory: 'Mandatory', optional: 'Optional', half_day: 'Half-day' };

const AGENDA_SHOWN = 6;

export function CalendarPanel({ phone = false }) {
  const [cursor, setCursor] = useState(startOfMonth(new Date()));
  const [selected, setSelected] = useState(agendaDay(new Date()));
  const [state, setState] = useState({ loading: true, available: true, events: [] });
  const [agendaTry, setAgendaTry] = useState(0);   // Try Again after a failed load
  const [birthdays, setBirthdays] = useState([]);   // [{name, month, day}] - whole roster, fetched once
  const [holidays, setHolidays] = useState([]);      // [{date, name, type}] - caller's own company, fetched once
  // Side-by-side (month grid | My Agenda) only makes sense with room for
  // both - on a phone the grid runs full width, agenda stacked below
  // (Pranshu, Sep 22: "this calendar should be full and the agenda below
  // it"). Oct 14: the panes used to sit in a flex-WRAP row, and a wrapping
  // row grows to its tallest child - so the agenda's own scroller never got
  // a height, the list spilled into the card body, and on a Mac (scrollbars
  // hidden) a long day just looked cut off; on a phone the month grid filled
  // the tile and the agenda never showed. Now the panes never wrap: the
  // board measures its own box and picks side-by-side or stacked, the month
  // grid tightens when the tile is short, and the agenda is the one thing
  // that scrolls (with a visible edge shadow and a count in its header).
  const isMobile = useIsMobile();
  const stackedLayout = phone || isMobile;
  const [box, setBox] = useState({ w: 0, h: 0 });
  // The day whose whole agenda is showing (Show All); any other day shows
  // its first AGENDA_SHOWN items - the tile sizes to its content now.
  const [allFor, setAllFor] = useState('');
  // A callback ref, not a mount-time effect: the measured box only exists
  // while the calendar is connected, so it can appear after mount (someone
  // connects Outlook) and must be observed then too.
  const roRef = useRef(null);
  const boxRef = useCallback((el) => {
    roRef.current?.disconnect();
    roRef.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setBox({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(el);
    roRef.current = ro;
  }, []);

  useEffect(() => {
    let alive = true;
    api.dashBirthdays().then(r => { if (alive) setBirthdays(r.birthdays || []); }).catch(() => {});
    api.dashHolidays().then(r => { if (alive) setHolidays(r.holidays || []); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  // Whether the user has ever tapped a day themselves - until they do, the
  // grid keeps following the real "today" as it rolls over past midnight on
  // a dashboard tab left open (the selection used to be set once at mount
  // and then just sit there, so the highlighted day silently went stale -
  // Pranshu, Sep 4: "'Today' stays constant... it should say Tomorrow/
  // Yesterday" - the button is a fixed jump-to-today control by design, like
  // Outlook/Google Calendar's own "Today" button, but the selection drifting
  // behind the real day was the actual bug).
  const pickedRef = useRef(false);
  const pick = (key) => { pickedRef.current = true; setSelected(key); };
  // The minute, for the phone list: a meeting that has ended leaves it and
  // Join appears ten minutes before a Teams meeting starts.
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Re-check the real date once a minute (and whenever the tab regains
  // focus) so a long-lived tab notices midnight passing.
  useEffect(() => {
    const sync = () => {
      setNowMs(Date.now());
      const now = agendaDay(new Date());
      setSelected((cur) => {
        if (pickedRef.current) return cur;
        if (cur === now) return cur;
        setCursor(startOfMonth(new Date()));
        return now;
      });
    };
    const t = setInterval(sync, 60_000);
    document.addEventListener('visibilitychange', sync);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', sync); };
  }, []);

  // Grid: Sun-Sat rows covering the whole month, padded with the tail of the
  // previous month and the head of the next so every week row is full.
  const gridStart = addDays(startOfMonth(cursor), -startOfMonth(cursor).getDay());
  const gridDays = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i));

  useEffect(() => {
    let alive = true;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const start = gridDays[0];
    const end = addDays(gridDays[41], 1);
    const load = (showLoading) => {
      if (showLoading) setState((s) => ({ ...s, loading: true }));
      api.dashAgenda(`${agendaDay(start)}T00:00:00`, `${agendaDay(end)}T00:00:00`, tz)
        .then((r) => { if (alive) setState({ loading: false, available: !!r.available, reason: r.reason || '', events: r.events || [] }); })
        // The month's first read failing is said in the agenda ("Nothing
        // scheduled" was a false statement); a background refresh that fails
        // keeps what is on screen.
        .catch(() => { if (alive) setState((s) => ({ ...s, loading: false, ...(showLoading ? { error: true } : null) })); });
    };
    load(true);
    const stop = pollWhileVisible(() => load(false), AGENDA_REFRESH_MS);
    return () => { alive = false; stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor.getFullYear(), cursor.getMonth(), agendaTry]);

  // An all-day event is on every day it covers (a trip shows on each day of
  // it, not only the first); a timed one on the day it starts.
  const byDay = eventsByDay(state.events);
  const birthdaysByMD = {};
  for (const b of birthdays) (birthdaysByMD[monthDay(b.month, b.day)] ||= []).push(b.name);
  // Unlike birthdays, a holiday is a fixed date (not a recurring month/day) -
  // "Diwali" falls on a different day each year, so this indexes on the
  // exact YYYY-MM-DD the admin set in Settings -> Company Setup, not a
  // repeating key.
  const holidaysByDate = {};
  for (const h of holidays) (holidaysByDate[h.date] ||= []).push({ name: h.name, type: h.type || 'mandatory' });

  const today = agendaDay(new Date());
  const selDate = new Date(selected + 'T00:00:00');
  // A day's items: holidays and birthdays first (they're all-day, same as
  // Outlook all-day events), then the real agenda, all-day before timed.
  const itemsFor = (key) => {
    const d = new Date(key + 'T00:00:00');
    return [
      ...(holidaysByDate[key] || []).map(h => ({ isHoliday: true, isAllDay: true, subject: h.name, holidayType: h.type })),
      ...(birthdaysByMD[monthDay(d.getMonth() + 1, d.getDate())] || []).map(name => ({ isBirthday: true, isAllDay: true, subject: `${name}'s Birthday` })),
      ...(byDay[key] || []).slice().sort(byStart),
    ];
  };
  const dayEvents = itemsFor(selected);
  const shownEvents = allFor === selected ? dayEvents : dayEvents.slice(0, AGENDA_SHOWN);
  // ‹ Today › steps the SELECTED day, not the visible month (Pranshu, Sep 4:
  // "when i click it... it should change the date in that current month") -
  // stepping past a month boundary follows the grid to the new month so the
  // newly-selected day is still visible.
  const dayNav = (delta) => {
    const next = addDays(selDate, delta);
    pick(agendaDay(next));
    if (next.getMonth() !== cursor.getMonth() || next.getFullYear() !== cursor.getFullYear()) {
      setCursor(startOfMonth(next));
    }
  };
  const yearNow = new Date().getFullYear();
  const yearOptions = Array.from({ length: 11 }, (_, i) => yearNow - 5 + i);
  const selectStyle = {
    border: 'none', background: 'transparent', color: 'var(--muted)', fontSize: stackedLayout ? 16 : 12, fontWeight: 600, // type-ok: iOS zooms a field under 16px
    fontFamily: 'var(--wk-font)', cursor: 'pointer', padding: '2px 0',
  };
  // ‹ Today ›: 36px targets on a phone (they were ~20px glyph buttons).
  const navBtn = { marginTop: 0, padding: '2px 6px', ...(stackedLayout ? { minWidth: 36, minHeight: 36, justifyContent: 'center' } : null) };

  // Side by side when there is room for a 210px month grid plus a readable
  // agenda; stacked otherwise (a phone, or a narrow tile). Before the first
  // measurement (w 0) the tile's own phone flag decides.
  const side = !stackedLayout && (box.w === 0 || box.w >= 400);
  // A short tile (minimum height) tightens the month grid's rows so the grid
  // never pushes past the card.
  const dense = side && box.h > 0 && box.h < 220;
  // A narrow agenda puts the times above the title instead of beside it.
  const agendaW = side ? box.w - 210 - 17 : box.w;
  const narrowAgenda = agendaW > 0 && agendaW < 260;
  const cellPad = dense ? '2px 0 3px' : '5px 0 7px';
  // No calendar to show (not a Microsoft 365 account): the month pickers and
  // the day steppers would move nothing, so the card is its title and the
  // one line that says why.
  const unavailable = !state.available && !state.loading;

  // A phone: the Outlook-widget glance (PhoneAgenda.jsx) - today ahead, then
  // tomorrow - instead of the month grid and the agenda under it.
  if (stackedLayout && !unavailable) {
    return (
      <PhoneAgenda todayKey={today} today={itemsFor(today)} tomorrow={itemsFor(agendaDay(addDays(new Date(`${today}T00:00:00`), 1)))}
        nowMs={nowMs} loading={state.loading && !state.events.length} error={!!state.error && !state.events.length}
        onRetry={() => setAgendaTry(n => n + 1)} />
    );
  }

  return (
    <Card
      title="Calendar"
      sub={unavailable ? undefined : (
        <span style={{ display: 'inline-flex', gap: 4 }}>
          <select value={cursor.getMonth()} onChange={e => setCursor(new Date(cursor.getFullYear(), +e.target.value, 1))} style={selectStyle} aria-label="Month">
            {MONTH_NAMES.map((m, i) => <option key={m} value={i}>{m}</option>)}
          </select>
          <select value={cursor.getFullYear()} onChange={e => setCursor(new Date(+e.target.value, cursor.getMonth(), 1))} style={selectStyle} aria-label="Year">
            {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </span>
      )}
      action={unavailable ? undefined : (
        <span style={{ display: 'inline-flex', gap: 2 }}>
          <button onClick={() => dayNav(-1)} className="link-btn" aria-label="Previous Day" title="Previous Day" style={navBtn}>‹</button>
          <button onClick={() => { pickedRef.current = false; setCursor(startOfMonth(new Date())); setSelected(agendaDay(new Date())); }} className="link-btn" style={{ ...navBtn, fontSize: 11 }}>Today</button>
          <button onClick={() => dayNav(1)} className="link-btn" aria-label="Next Day" title="Next Day" style={navBtn}>›</button>
        </span>
      )}
    >
      {unavailable ? (
        <div data-widget-unavailable style={{ fontSize: 13, color: 'var(--muted)', padding: 'var(--dash-empty-pad, 24px 8px)', textAlign: 'center', lineHeight: 1.5 }}>
          {state.reason === 'acting_as'
            ? "A person's calendar is their own, so it is not shown while you act as them."
            : "Your calendar isn't connected - this widget shows the Outlook calendar of Microsoft 365 accounts."}
        </div>
      ) : (
        <div ref={boxRef} style={{ display: 'flex', flexDirection: side ? 'row' : 'column', gap: side ? 17 : 10, height: '100%', minHeight: 0, boxSizing: 'border-box' }}>
          {/* Month grid: fixed width beside the agenda; full width stacked. */}
          <div style={side ? { flex: '0 0 210px', width: 210, minHeight: 0 } : { flex: '0 0 auto', width: '100%' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 2, textAlign: 'center', marginBottom: dense ? 2 : 4 }}>
              {MONTH_WEEKDAYS.map((w, i) => (
                <div key={i} style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', padding: dense ? '1px 0' : '2px 0' }}>{w}</div>
              ))}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: dense ? 1 : 2 }}>
              {gridDays.map((d) => {
                const key = agendaDay(d);
                const inMonth = d.getMonth() === cursor.getMonth();
                const isToday = key === today;
                const isSelected = key === selected;
                const count = (byDay[key] || []).length;
                const hasBirthday = !!birthdaysByMD[monthDay(d.getMonth() + 1, d.getDate())];
                const hasHoliday = !!holidaysByDate[key];
                return (
                  <button key={key} onClick={() => pick(key)} aria-label={formatDate(d)} aria-pressed={isSelected}
                    style={{
                      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2,
                      padding: cellPad, minHeight: stackedLayout ? 36 : undefined, justifyContent: 'center',
                      border: 'none', borderRadius: 8, cursor: 'pointer',
                      background: isSelected ? 'hsl(var(--color-blue-solid))' : 'transparent',
                      fontFamily: 'var(--wk-font)',
                    }}>
                    <span style={{
                      fontSize: 13, fontWeight: isToday ? 800 : 600, lineHeight: 1,
                      color: isSelected ? '#fff' : !inMonth ? 'var(--wk-faint)' : isToday ? 'hsl(var(--color-blue))' : 'var(--ink)',
                    }}>{d.getDate()}</span>
                    <span style={{ display: 'inline-flex', gap: 3, height: 4 }}>
                      {count > 0 && (
                        <span style={{ width: 4, height: 4, borderRadius: '50%', background: isSelected ? '#fff' : 'hsl(var(--color-blue-solid))' }} />
                      )}
                      {hasBirthday && (
                        <span style={{ width: 4, height: 4, borderRadius: '50%', background: isSelected ? '#fff' : 'hsl(var(--color-gold))' }} />
                      )}
                      {hasHoliday && (
                        <span style={{ width: 4, height: 4, borderRadius: '50%', background: isSelected ? '#fff' : 'hsl(var(--color-red-solid))' }} />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {/* My Agenda, for whichever day is selected in the grid - the same
              `state.events` fetch filtered to `selected`, so it can never
              disagree with the dots on the left. The ONLY scroller here. */}
          <div style={side
            ? { flex: '1 1 0', minWidth: 0, minHeight: 0, borderLeft: '1px solid var(--line)', paddingLeft: 17, display: 'flex', flexDirection: 'column' }
            : { flex: '1 1 0', minHeight: 140, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--line)', paddingTop: 10 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, padding: '0 2px 8px' }}>
              <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                My Agenda{selected !== today ? ` · ${formatMonthDay(selDate)}` : ''}
              </span>
              {!state.loading && dayEvents.length > 0 && (
                <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  {dayEvents.length} {dayEvents.length === 1 ? 'item' : 'items'}
                </span>
              )}
            </div>
            <div className="dash-scroll" style={{ flex: 1, minHeight: 0 }} tabIndex={0} aria-label="My Agenda">
              {state.loading ? (
                <WidgetSkeleton />
              ) : dayEvents.length === 0 && !state.error ? (
                <div style={{ fontSize: 13, color: 'var(--muted)', padding: '12px 4px', textAlign: 'center' }}>Nothing scheduled.</div>
              ) : (<>
                {state.error && <WidgetError message="Couldn't load your calendar." onRetry={() => setAgendaTry(n => n + 1)} />}
                {shownEvents.map((ev, i) => {
                  const when = ev.isHoliday ? <><PartyPopper size={12} /> All day</> : ev.isBirthday ? <><CakeSlice size={12} /> All day</> : ev.isAllDay ? 'All day' : agendaTime(ev.start);
                  const until = !ev.isAllDay && ev.end ? `until ${agendaTime(ev.end)}` : '';
                  const whenColor = ev.isHoliday ? 'hsl(var(--color-red))' : ev.isBirthday ? 'hsl(var(--color-gold))' : 'var(--muted)';
                  return (
                    <div key={ev.isHoliday ? `hol-${i}` : ev.isBirthday ? `bday-${i}` : `${ev.start}-${i}`} className="task-row"
                      style={{ alignItems: 'flex-start', gap: 10, cursor: ev.webLink ? 'pointer' : 'default', ...(narrowAgenda ? { flexDirection: 'column', gap: 2 } : null) }}
                      onClick={() => { if (ev.webLink) window.open(ev.webLink, '_blank', 'noopener,noreferrer'); }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: whenColor, fontVariantNumeric: 'tabular-nums', flexShrink: 0, minWidth: narrowAgenda ? 0 : 62, paddingTop: 1, display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                        {when}{narrowAgenda && until && <span style={{ fontWeight: 500 }}>&nbsp;{until}</span>}
                      </div>
                      <div style={{ flex: 1, minWidth: 0, width: narrowAgenda ? '100%' : undefined }}>
                        <div className="task-title" title={ev.subject} style={{ display: '-webkit-box', WebkitLineClamp: stackedLayout ? 3 : 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', textOverflow: 'ellipsis', overflowWrap: 'anywhere' }}>{ev.subject}</div>
                        {ev.isHoliday && (
                          <div className="task-dept">Company Holiday ({HOLIDAY_TYPE_LABEL[ev.holidayType] || 'Mandatory'})</div>
                        )}
                        {(ev.location || ev.joinUrl) && (
                          <div className="task-dept" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {ev.joinUrl ? (
                              <a href={ev.joinUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                                style={{ color: 'hsl(var(--color-blue))', fontWeight: 600, textDecoration: 'none', display: 'inline-block', padding: stackedLayout ? '6px 0' : 0 }}>
                                Join Teams Meeting
                              </a>
                            ) : ev.location}
                          </div>
                        )}
                      </div>
                      {!narrowAgenda && until && (
                        <div style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0, paddingTop: 2, whiteSpace: 'nowrap' }}>{until}</div>
                      )}
                    </div>
                  );
                })}
                <MoreRow count={dayEvents.length - shownEvents.length} label={`Show All (${dayEvents.length})`} onClick={() => setAllFor(selected)} />
              </>)}
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
