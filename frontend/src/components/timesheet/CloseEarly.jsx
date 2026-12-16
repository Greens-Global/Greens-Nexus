// Close & Finalize Early (Neil, 12/16/2026: "If an employee leaves or is on
// suspension and it's mid-pay period ... available to the manager and HR only
// ... a secondary 'are you sure?' ... with a hold to finalize button ... print
// and sign or send for signature as usual"; then "Any time for any reason - no
// quiet line make it an option to close and finalize manually").
//
// The way a Time Sheet is approved before its pay period ends. The manager
// side or HR picks why, the last day worked and how it is signed, then holds
// to confirm. The hours are approved through that day and the days after it
// stay empty. Then: print and sign, Nexus Sign (to an address the person can
// still open), or - HR only - finalize now without a signature. The rules are
// the server's (timesheet_review.close_early).
import { useState } from 'react';
import { AlertTriangle, CalendarX, FileSignature, Printer, Send, Lock } from 'lucide-react';
import { Modal, DateField } from '../../tasks/components';
import { dialog } from '../../ui/dialog';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { formatHMWords as hoursText } from '../../lib/hoursText';

// The server keeps these words for the keys (timesheet_review.CLOSE_REASONS);
// "Something Else" sends what was typed.
const REASONS = [
  { key: 'leaving', label: 'Leaving the Company' },
  { key: 'suspended', label: 'Suspended' },
  { key: 'leave', label: 'Leave of Absence' },
  { key: 'other', label: 'Something Else' },
];

const dayAfter = (iso) => {
  const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
};

// Minutes worked from the period's first day through `through`.
const workedThrough = (perDay, through) =>
  Object.entries(perDay || {}).reduce((n, [d, m]) => (d <= through ? n + (m || 0) : n), 0);

// The button beside Review & Approve - a real choice, never a quiet line.
export function CloseEarlyButton({ disabled, onOpen }) {
  return (
    <button type="button" data-close-early className="secondary-btn" disabled={disabled} onClick={onOpen}
      title="Someone leaving or suspended before the pay period ends: close their time sheet on the last day worked"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, whiteSpace: 'nowrap' }}>
      <CalendarX size={13} aria-hidden /> Close &amp; Finalize Early
    </button>
  );
}

const LABEL = { fontSize: 13, fontWeight: 600, margin: '0 0 6px' };
const ROW = { padding: '14px 0', borderTop: '1px solid var(--line)' };
const CHOICE = { display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, margin: '0 0 8px', cursor: 'pointer' };
// Neil, 12/16/2026: 'Make sure you put a "Warning: Pay Period has not yet
// ended"'. One quiet line in the warning color with its icon (DESIGN.md:
// warnings stay yellow + icon) - never a boxed strip. On the sheet and on
// the "Are you sure?" both.
export function PeriodWarning({ end, style }) {
  return (
    <div role="alert" data-period-warning
      style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--warn-fg)', fontSize: 14, fontWeight: 600, ...style }}>
      <AlertTriangle size={15} aria-hidden="true" />
      <span>Warning: Pay Period has not yet ended{end ? ` - it runs to ${formatDate(end)}` : ''}</span>
    </div>
  );
}

const TITLE = { fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 };

export function CloseEarlySheet({ review, name, onClose, onClosed }) {
  const ce = review.closeEarly || {};
  const emp = name(review.employeeEmail) || 'the employee';
  const first = emp.split(' ')[0];
  const [reason, setReason] = useState(ce.left ? 'leaving' : '');
  const [other, setOther] = useState('');
  const [through, setThrough] = useState(ce.lastWorked || '');
  const [how, setHow] = useState('paper');
  const [to, setTo] = useState(ce.personalEmail || ce.workEmail || '');
  const [note, setNote] = useState('');
  const worked = workedThrough(ce.workedThrough, through);
  const why = reason === 'other' ? other.trim() : reason;
  const ready = why.length >= 3 && !!through && (how !== 'email' || !!to);
  const rest = through && through < review.periodEnd
    ? ` ${formatDate(dayAfter(through))} - ${formatDate(review.periodEnd)} stays empty, and nothing can be added to it unless HR unlocks the time sheet.`
    : '';
  const next = {
    paper: `Then print it and have ${first} sign it. HR closes it off once the signed copy is back.`,
    email: `Nexus Sign then sends it to ${to} to sign.`,
    none: 'It is finalized for payroll now, without their signature.',
  }[how];

  async function go() {
    // The object form: dialog.confirm reads a lone object (a React element
    // included) as its options, so the message goes in as `message`.
    await dialog.confirm({
      message: (
        <>
          <PeriodWarning end={review.periodEnd} style={{ marginBottom: 8 }} />
          <div>{`This approves ${hoursText(worked)} through ${formatDate(through)}.${rest} ${next}`}</div>
        </>
      ),
      title: `Close ${emp}'s Time Sheet Early?`, hold: true,
      confirmText: how === 'none' ? 'Close and Finalize' : 'Close Early', doneText: 'Closed',
      holdIcon: how === 'none' ? Lock : FileSignature,
      onConfirm: async () => { await onClosed?.({ reason: why, through, how, to: how === 'email' ? to : '', note: note.trim() }); onClose(); },
    });
  }

  return (
    <Modal title="Close & Finalize Early" onClose={onClose} width="560px" minHeight="auto"
      footer={(
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
          <button className="secondary-btn" onClick={onClose}>Cancel</button>
          <button className="primary-btn" disabled={!ready} onClick={go}
            title={ready ? undefined : 'Say why and pick the last day worked'}>Continue</button>
        </div>
      )}>
      <PeriodWarning end={review.periodEnd} style={{ marginBottom: 8 }} />
      <p style={{ fontSize: 14, margin: '0 0 6px' }}>
        Closes {emp}'s time sheet before the pay period ends on {formatDate(review.periodEnd)}. Their hours are approved through the last day worked, then it is signed and finalized as usual.
      </p>

      <div style={ROW}>
        <div style={LABEL}>Why</div>
        {REASONS.map((r) => (
          <label key={r.key} style={{ ...CHOICE, alignItems: 'center' }}>
            <input type="radio" name="ce-why" checked={reason === r.key} onChange={() => setReason(r.key)} />
            <span style={{ fontWeight: 600 }}>{r.label}</span>
          </label>
        ))}
        {reason === 'other' && (
          <input className="form-input" autoFocus value={other} onChange={(e) => setOther(e.target.value)} maxLength={200}
            placeholder="Say why (required)" aria-label="Why it is closed early" style={{ width: '100%', fontSize: 13 }} />
        )}
      </div>

      <div style={ROW}>
        <div style={LABEL}>Last Day Worked</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ width: 170 }}><DateField value={through} onChange={setThrough} min={review.periodStart} max={ce.today || ''} /></div>
          {through && <span style={{ fontSize: 13 }}>{hoursText(worked)} worked {formatDate(review.periodStart)} - {formatDate(through)}</span>}
        </div>
        <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>
          {ce.lastWorked ? `Their last time is on ${formatDate(ce.lastWorked)}.` : 'No time in this pay period yet.'}
          {review.payType === 'fixed' ? ' Salary stops after the last day worked.' : ''}
        </p>
      </div>

      <div style={ROW}>
        <div style={LABEL}>How It Is Signed</div>
        <label style={CHOICE}>
          <input type="radio" name="ce-how" checked={how === 'paper'} onChange={() => setHow('paper')} style={{ marginTop: 3 }} />
          <span><span style={TITLE}><Printer size={13} /> Print and Sign</span><br />
            <span style={{ color: 'var(--muted)' }}>Print it here. HR closes it off as signed on paper as soon as it is back - no waiting.</span></span>
        </label>
        <label style={CHOICE}>
          <input type="radio" name="ce-how" checked={how === 'email'} onChange={() => setHow('email')} style={{ marginTop: 3 }} />
          <span style={{ flex: 1 }}><span style={TITLE}><Send size={13} /> Send for Signature</span><br />
            <span style={{ color: 'var(--muted)' }}>Nexus Sign, as usual - to an address they can still open.</span>
            {how === 'email' && (
              <select className="form-input" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Send it to"
                style={{ display: 'block', marginTop: 8, fontSize: 13, width: '100%' }}>
                {ce.personalEmail && <option value={ce.personalEmail}>{ce.personalEmail} (personal, from People)</option>}
                {ce.workEmail && <option value={ce.workEmail}>{ce.workEmail} (work{ce.left ? ' - they may no longer have access' : ''})</option>}
              </select>
            )}
          </span>
        </label>
        {review.isHr && (
          <label style={{ ...CHOICE, margin: 0 }}>
            <input type="radio" name="ce-how" checked={how === 'none'} onChange={() => setHow('none')} style={{ marginTop: 3 }} />
            <span><span style={TITLE}><Lock size={13} /> Finalize Now Without a Signature</span><br />
              <span style={{ color: 'var(--muted)' }}>HR only. It goes to payroll now, and the history says it was not signed.</span></span>
          </label>
        )}
      </div>

      <div style={ROW}>
        <div style={LABEL}>Note for Payroll (Optional)</div>
        <textarea className="form-input" rows={2} maxLength={400} value={note} onChange={(e) => setNote(e.target.value)}
          placeholder="Anything payroll should know about the final pay" style={{ width: '100%', fontSize: 13, resize: 'vertical' }} />
        <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>
          It is logged on the time sheet with your name. {review.isHr ? `${name(review.managerEmail) || 'Their manager'} is told.` : 'HR is told.'}
        </p>
      </div>
    </Modal>
  );
}

// The panel's words once a time sheet was closed early: who, why, the last
// day worked, and - while it waits - how it is being signed.
export function ClosedEarlyLine({ review, name, printButton }) {
  const c = review.closedEarly || {};
  const waiting = review.status !== 'completed';
  return (
    <div data-closed-early style={{ margin: '0 0 10px' }}>
      <p style={{ fontSize: 13, margin: waiting ? '0 0 8px' : 0 }}>
        <span style={{ fontWeight: 700 }}>Closed early</span> by {name(c.by) || 'HR'} on {formatDateTime(c.at)} - {c.reason}, last day worked {formatDate(c.through)}.
        {c.through && c.through < review.periodEnd ? ` ${formatDate(dayAfter(c.through))} - ${formatDate(review.periodEnd)} stays empty.` : ''}
        {c.note ? <span style={{ color: 'var(--muted)' }}> "{c.note}"</span> : null}
      </p>
      {waiting && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
          <span>{c.how === 'paper' ? 'Waiting for the signed paper copy.' : `Sent for signature to ${c.sentTo}.`}</span>
          {printButton}
        </div>
      )}
    </div>
  );
}
