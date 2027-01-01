// The purchase request form (moved out of the old Purchase view, Neil Oct 22
// 2026: Purchase Requisition now lives in Workday > Purchase Requests). Workday
// shows it in the New Purchase Request popup; the logic is unchanged.
import { useState, useEffect, useRef } from 'react';
import { Send, User, Users, Link2 } from 'lucide-react';
import { useMsal } from '@azure/msal-react';
import { useRequisitions } from '../contexts/RequisitionContext';
import { cleanName } from '../lib/utils';
import { usePeopleDirectory, useItemApprovers } from '../lib/queries';
import { isOwnRequest } from '../lib/ownRequest';
import JobTagSelect from './JobTagSelect';
import VendorPick from './VendorPick';
import { api } from '../api';
import LoadingButton from '../ui/LoadingButton';

const ITEMS = ['Laptop','PC','Monitors','Speakers','Headset','Mouse','Keyboard','Battery Backup','Webcam','Safety Vest','Safety Helmet','Hand Tools','Power Tools','Nametag','Uniforms','Keys & Key Sets','Tablet','Phone'];
const OTHER_ITEM = '__other__';
const DEPTS = ['Operations','Accounting','IT Support','Real Estate','Marketing','Admin','Construction'];

// Labels are weight, never capitals (Neil, 11/17/2026).
const FL = { fontSize: 12, fontWeight: 600, color: 'var(--muted)', display: 'block', marginBottom: 6 };
const OPT = <span style={{ fontWeight: 400 }}> (optional)</span>;

/** `onSubmitted()` runs once the backend has accepted the request. */
export default function PurchaseRequestForm({ onSubmitted, onCancel }) {
  const { submitRequisition } = useRequisitions() || {};
  const { accounts } = useMsal();
  const myName = cleanName(accounts[0]?.name ?? '');

  const [forSelf,      setForSelf]      = useState(true);
  const [behalfName,   setBehalfName]   = useState('');
  const [item,         setItem]         = useState('');
  const [customItem,   setCustomItem]   = useState('');
  const [qty,          setQty]          = useState(1);
  const [dept,         setDept]         = useState('Operations');
  const [reason,       setReason]       = useState('');
  const [refLink,      setRefLink]      = useState('');
  const [jobId,        setJobId]        = useState('');   // optional construction job (plan phase 4)
  // What it should cost, who from and where (Neil, 12/05/2026) - each optional.
  const [amount,       setAmount]       = useState('');
  const [vendor,       setVendor]       = useState({ name: '', vendorId: '' });
  const [propertyId,   setPropertyId]   = useState('');
  const [properties,   setProperties]   = useState([]);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getTicketProperties?.())
      .then((r) => { if (live) setProperties(Array.isArray(r?.properties) ? r.properties : []); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  const amountBad = amount.trim() !== '' && !/^\$?(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(amount.trim());
  const [submitError,  setSubmitError]  = useState('');   // P0-6: shown when the submit actually fails
  const [submitting,   setSubmitting]   = useState(false);
  const { data: directory = [] } = usePeopleDirectory();   // shared cache across all pickers
  const { data: managers = [] } = useItemApprovers();     // manager list - only the picked one is notified
  const [approverEmail, setApproverEmail] = useState('');

  useEffect(() => {
    let remembered = null;
    try { remembered = localStorage.getItem('nexus-approver-email'); } catch { /* ignore */ }
    if (remembered && managers.some(a => a.email === remembered)) setApproverEmail(remembered);
  }, [managers]);


  const isOther       = item === OTHER_ITEM;
  const resolvedItem  = isOther ? customItem.trim() : item;
  const employeeName  = forSelf ? myName : behalfName.trim();
  // Match against the directory so the requisition lands in THEIR log
  // (employee_email), not the submitter's. The datalist inserts "Name - email",
  // so resolve on that first - this disambiguates duplicate display names by
  // email (P4). Fall back to a plain name only when it's uniquely a single
  // person, so a typed-but-not-picked unique name still works.
  const behalfQuery   = behalfName.trim().toLowerCase();
  const behalfByName  = directory.filter(d => (d.name || '').toLowerCase() === behalfQuery);
  const behalfMatch   = !forSelf && behalfQuery
    ? (directory.find(d => `${d.name} - ${d.email}`.toLowerCase() === behalfQuery)
       || (behalfByName.length === 1 ? behalfByName[0] : null))
    : null;
  // Nobody decides a request they made or that is for them (the server refuses it too).
  const approvers     = managers.filter(m => !isOwnRequest({ employeeEmail: behalfMatch?.email, submittedByEmail: accounts[0]?.username }, m.email));
  const approver      = approvers.find(a => a.email === approverEmail) || null;
  const canSubmit     = resolvedItem && employeeName && reason.trim() && approver && (forSelf || behalfMatch) && !amountBad;

  // Accepted, and the form about to close: nothing is submitted twice meanwhile.
  const accepted = useRef(false);
  const submitted = () => { accepted.current = false; onSubmitted?.(); };
  // True once the backend accepted the request; throws when it did not (the
  // reason is over the buttons).
  const send = async () => {
    if (!canSubmit || submitting || accepted.current) return false;
    // Reference link travels inside the reason so no backend change is needed
    const fullReason = refLink.trim() ? `${reason.trim()}\nReference: ${refLink.trim()}` : reason.trim();
    // Notification is created by the BACKEND (targeted at the picked manager) -
    // employees can't write to the notifications API, so a client-side
    // addNotification here silently 403'd and nobody ever got notified.
    setSubmitting(true); setSubmitError('');
    try {
      // P0-6: await the real result. submitRequisition rejects on failure -
      // only report success once the backend has actually accepted it. On
      // failure the form (and the typed reason) is kept.
      await submitRequisition({
        employeeName, employeeDept: dept, item: resolvedItem, quantity: qty, reason: fullReason,
        employeeEmail: forSelf ? '' : behalfMatch?.email || '',
        approverEmail: approver.email,
        jobId,
        estAmount: amount.trim(), vendorName: vendor.name.trim(), vendorId: vendor.name.trim() ? vendor.vendorId : '', propertyAssetId: propertyId,
      });
      try { localStorage.setItem('nexus-approver-email', approver.email); } catch { /* ignore */ }
      setItem(''); setCustomItem(''); setQty(1); setDept('Operations'); setReason(''); setRefLink(''); setJobId('');
      setAmount(''); setVendor({ name: '', vendorId: '' }); setPropertyId('');
      setForSelf(true); setBehalfName('');
      accepted.current = true;
      return true;
    } catch (err) {
      setSubmitError(err?.message || 'Could not submit the request. Please try again.');
      throw err;
    } finally {
      setSubmitting(false);
    }
  };
  // Enter in a field closes the form at once; the button shows its check first.
  const handleSubmit = (e) => {
    e.preventDefault();
    send().then((ok) => { if (ok) submitted(); }, () => {});
  };

  return (
    <form onSubmit={handleSubmit} aria-label="New Purchase Request" className="nx-fill">
      <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 18px' }}>
        Ask for anything the company needs to buy - equipment, materials, software, or something new.
      </p>

      {/* Who is this for */}
      <div style={{ marginBottom:20 }}>
        <label style={FL}>Who Is This Request For?</label>
        <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
          <button type="button" onClick={() => setForSelf(true)}
            style={{ display:'inline-flex', alignItems:'center', gap:7, padding:'8px 16px', borderRadius:10,
              border:`1px solid ${forSelf ? 'var(--pine)' : 'var(--line)'}`,
              background: forSelf ? 'hsla(var(--color-green),0.08)' : 'var(--card)',
              color: forSelf ? 'hsl(var(--color-green))' : 'var(--muted)',
              fontWeight:700, fontSize:13, cursor:'pointer', fontFamily:'Inter,sans-serif' }}>
            <User size={14} /> Myself{myName ? ` - ${myName}` : ''}
          </button>
          <button type="button" onClick={() => setForSelf(false)}
            style={{ display:'inline-flex', alignItems:'center', gap:7, padding:'8px 16px', borderRadius:10,
              border:`1px solid ${!forSelf ? 'var(--pine)' : 'var(--line)'}`,
              background: !forSelf ? 'hsla(var(--color-green),0.08)' : 'var(--card)',
              color: !forSelf ? 'hsl(var(--color-green))' : 'var(--muted)',
              fontWeight:700, fontSize:13, cursor:'pointer', fontFamily:'Inter,sans-serif' }}>
            <Users size={14} /> Someone Else
          </button>
        </div>
        {!forSelf && (
          <>
            <input className="form-input" style={{ width:'100%', maxWidth:380, marginTop:10 }}
              placeholder="Start typing their name…" list="behalf-people"
              value={behalfName} onChange={e => setBehalfName(e.target.value)} autoFocus />
            <datalist id="behalf-people">
              {/* Value carries the email so duplicate names resolve to the
                  right account when picked (P4). */}
              {directory.map(d => <option key={d.email} value={`${d.name} - ${d.email}`} />)}
            </datalist>
            {behalfName.trim() && !behalfMatch && (
              <p style={{ fontSize:12, color:'hsl(var(--color-orange))', margin:'6px 0 0' }}>
                Pick a name from the list so the request shows in their requests.
              </p>
            )}
            {behalfMatch && (
              <p style={{ fontSize:12, color:'hsl(var(--color-green))', margin:'6px 0 0' }}>
                ✓ Will appear in {behalfMatch.name}'s purchase requests ({behalfMatch.email})
              </p>
            )}
          </>
        )}
      </div>

      {/* Item + qty + dept */}
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(200px,1fr))', gap:16, marginBottom:20 }}>
        <div>
          <label style={FL} htmlFor="pr-item">What Do You Need? <span style={{ color:'hsl(var(--color-red))' }}>*</span></label>
          <select id="pr-item" className="form-select" style={{ width:'100%' }} required value={item} onChange={e => setItem(e.target.value)}>
            <option value="" disabled>Select an item…</option>
            {ITEMS.map(i => <option key={i}>{i}</option>)}
            <option value={OTHER_ITEM}>Something else (type it in)…</option>
          </select>
          {isOther && (
            <input className="form-input" style={{ width:'100%', marginTop:8 }} autoFocus
              placeholder="Describe the item - e.g. Dell UltraSharp 32&quot; monitor"
              value={customItem} onChange={e => setCustomItem(e.target.value)} />
          )}
        </div>
        <div>
          <label style={FL} htmlFor="pr-qty">Quantity <span style={{ color:'hsl(var(--color-red))' }}>*</span></label>
          <input id="pr-qty" type="number" className="form-input" style={{ width:'100%' }} min="1" required
            value={qty} onChange={e => setQty(e.target.value)} />
        </div>
        <div>
          <label style={FL} htmlFor="pr-dept">Department</label>
          <select id="pr-dept" className="form-select" style={{ width:'100%' }} value={dept} onChange={e => setDept(e.target.value)}>
            {DEPTS.map(d => <option key={d}>{d}</option>)}
          </select>
        </div>
      </div>

      {/* Reason */}
      <div className="nx-fill" style={{ marginBottom:20 }}>
        <label style={FL} htmlFor="pr-reason">Reason / Justification <span style={{ color:'hsl(var(--color-red))' }}>*</span></label>
        <textarea id="pr-reason" className="form-input" rows={4} required
          placeholder="Give the approver enough detail to say yes - what is it for, why now, any specs that matter…"
          value={reason} onChange={e => setReason(e.target.value)}
          style={{ width:'100%', resize:'vertical', lineHeight:1.5 }} />
      </div>

      {/* Who should approve - only the picked manager is notified */}
      <div style={{ marginBottom:20 }}>
        <label style={FL} htmlFor="pr-approver">Who Should Approve This? <span style={{ color:'hsl(var(--color-red))' }}>*</span></label>
        <select id="pr-approver" className="form-select" style={{ width:'100%', maxWidth:380 }} required
          value={approverEmail} onChange={e => setApproverEmail(e.target.value)}>
          <option value="">- select a manager -</option>
          {approvers.map(a => <option key={a.email} value={a.email}>{a.name}</option>)}
        </select>
        <p style={{ fontSize:12, color:'var(--muted)', margin:'6px 0 0' }}>
          Only this manager will be notified of your request.
        </p>
      </div>

      {/* The construction job it is for - only for people on a job */}
      <div style={{ marginBottom:20 }}>
        <JobTagSelect id="pr-job" value={jobId} onChange={setJobId} label="Job (Optional)" labelStyle={FL}
          style={{ width:'100%', maxWidth:380 }} hint="Pick the job this is for - it shows on the job's Money tab." />
      </div>

      {/* What it should cost, who from and where - each optional */}
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(200px,1fr))', gap:16, marginBottom:20 }}>
        <div>
          <label style={FL} htmlFor="pr-amount">Expected Cost{OPT}</label>
          <input id="pr-amount" className="form-input" style={{ width:'100%', ...(amountBad ? { borderColor:'hsl(var(--color-red))' } : null) }}
            inputMode="decimal" placeholder="$0.00" value={amount} onChange={e => setAmount(e.target.value)} />
          {amountBad && <p role="alert" style={{ fontSize:12, color:'hsl(var(--color-red))', margin:'6px 0 0' }}>An amount like 1250.50</p>}
        </div>
        <div>
          <label style={FL} htmlFor="pr-vendor">Vendor{OPT}</label>
          <VendorPick id="pr-vendor" className="form-input" style={{ width:'100%' }} placeholder="Who it would be bought from"
            name={vendor.name} vendorId={vendor.vendorId} onChange={setVendor} />
        </div>
        {properties.length > 0 && (
          <div>
            <label style={FL} htmlFor="pr-property">Property{OPT}</label>
            <select id="pr-property" className="form-select" style={{ width:'100%' }} value={propertyId} onChange={e => setPropertyId(e.target.value)}>
              <option value="">No Property</option>
              {properties.map(pr => <option key={pr.id} value={pr.id}>{pr.parentName ? `${pr.parentName} - ${pr.name}` : pr.name}</option>)}
            </select>
          </div>
        )}
      </div>

      {/* Reference link */}
      <div style={{ marginBottom:24 }}>
        <label style={FL} htmlFor="pr-ref"><Link2 size={11} style={{ display:'inline', verticalAlign:'-1px', marginRight:4 }} />Reference Link <span style={{ fontSize:11, fontWeight:400 }}>(optional - product page, quote, or spec sheet)</span></label>
        <input id="pr-ref" type="url" className="form-input" style={{ width:'100%' }}
          placeholder="https://…" value={refLink} onChange={e => setRefLink(e.target.value)} />
      </div>

      {submitError && (
        <p role="alert" style={{ color:'hsl(var(--color-red))', fontSize:13, fontWeight:600, margin:'0 0 12px' }}>
          {submitError}
        </p>
      )}
      <div style={{ display:'flex', gap:10, justifyContent:'flex-end', flexWrap:'wrap' }}>
        {onCancel && <button type="button" className="secondary-btn" onClick={onCancel} disabled={submitting}>Cancel</button>}
        <LoadingButton onClick={() => send().then((ok) => (ok ? submitted : false))} disabled={!canSubmit || submitting}
          icon={<Send size={14} />} busyLabel="Submitting…" doneLabel="Submitted"
          style={{ padding:'10px 26px', fontSize:14, opacity: (!canSubmit || submitting) ? 0.5 : 1 }}>Submit Request</LoadingButton>
      </div>
    </form>
  );
}
