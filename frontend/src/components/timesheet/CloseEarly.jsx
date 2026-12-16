// Close a Time Sheet early (PROPOSAL, 12/16/2026 - Neil: "If an employee
// leaves or is on suspension and it's mid-pay period ... we have no option to
// do so as HR ... available to the manager and HR only ... a secondary 'are
// you sure?' ... with a hold to finalize button ... print and sign or send for
// signature as usual").
//
// The ONE way a time sheet is approved before its pay period ends: the
// person is leaving or is suspended without pay. The manager or HR picks the
// last day worked and how it is signed, then holds to confirm. The hours are
// approved through that day, the rest of the period is locked, and the
// employee signs as usual - on paper or in Nexus Sign (to the address they
// can still open). Everything after that is the ordinary review.
import { useState } from 'react';
import { FileSignature, Printer, Send, CalendarX } from 'lucide-react';
import { Modal, DateField } from '../../tasks/components';
import { dialog } from '../../ui/dialog';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { formatHMWords as hoursText } from '../../lib/hoursText';

export const CLOSE_REASONS = [
  { key: 'leaving', label: 'Leaving the Company', line: 'Their last day worked ends the time sheet. Final pay is worked out from it.' },
  { key: 'suspended', label: 'Suspended Without Pay', line: 'Hours stop on their last day worked. If they return in this pay period, HR unlocks it to add the new days.' },
];

const dayAfter = (iso) => {
  const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
};

// "Leaving or suspended before 12/19/2026? Close This Time Sheet Early" - one
// quiet line under the approval row, never a button of its own on the bar.
export function CloseEarlyLine({ review, onOpen }) {
  return (
    <p data-close-early style={{ fontSize: 13, margin: '10px 0 0', color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <CalendarX size={13} aria-hidden />
      Leaving or suspended before {formatDate(review.periodEnd)}?
      <button type="button" onClick={onOpen}
        style={{ background: 'none', border: 0, padding: 0, font: 'inherit', fontWeight: 600, color: 'hsl(var(--color-green))', cursor: 'pointer' }}>
        Close This Time Sheet Early
      </button>
    </p>
  );
}

const LABEL = { fontSize: 13, fontWeight: 600, margin: '0 0 6px' };
const ROW = { padding: '14px 0', borderTop: '1px solid var(--line)' };

export function CloseEarlySheet({ review, name, onClose, onClosed }) {
  const ce = review.closeEarly || {};
  const emp = name(review.employeeEmail) || 'the employee';
  const first = emp.split(' ')[0];
  const [reason, setReason] = useState(ce.left ? 'leaving' : '');
  const [through, setThrough] = useState(ce.lastWorked || '');
  const [how, setHow] = useState('paper');
  const [to, setTo] = useState(ce.personalEmail || ce.workEmail || '');
  const [note, setNote] = useState('');
  const worked = (ce.workedThrough || {})[through] ?? ce.workedMin ?? 0;
  const ready = !!reason && !!through && (how === 'paper' || !!to);
  const locked = `${formatDate(dayAfter(through || review.periodStart))} - ${formatDate(review.periodEnd)}`;

  async function go() {
    await dialog.confirm(
      `This approves ${hoursText(worked)} through ${formatDate(through)} and locks ${locked}. Nothing can be added to those days unless HR unlocks the time sheet. ${how === 'paper'
        ? `Print it and have ${first} sign it.` : `Nexus Sign sends it to ${to}.`}`,
      { title: `Close ${emp}'s Time Sheet Early?`, hold: true, confirmText: 'Close Early', doneText: 'Closed',
        holdIcon: FileSignature,
        onConfirm: async () => { await onClosed?.({ reason, through, how, to, note: note.trim() }); onClose(); } });
  }

  return (
    <Modal title="Close Time Sheet Early" onClose={onClose} width="560px" minHeight="auto"
      footer={(
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
          <button className="secondary-btn" onClick={onClose}>Cancel</button>
          <button className="primary-btn" disabled={!ready} onClick={go}
            title={ready ? undefined : 'Pick why and the last day worked'}>Continue</button>
        </div>
      )}>
      <p style={{ fontSize: 14, margin: '0 0 6px' }}>
        Only for someone who is leaving or suspended without pay before the pay period ends on {formatDate(review.periodEnd)}. {emp}'s hours are approved through their last day worked and the rest of the period is locked. Then they sign it as usual.
      </p>
      {ce.statusLine && <p style={{ fontSize: 13, margin: '0 0 12px', color: 'var(--muted)' }}>{ce.statusLine}</p>}

      <div style={ROW}>
        <div style={LABEL}>Why</div>
        {CLOSE_REASONS.map((r) => (
          <label key={r.key} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, margin: '0 0 8px', cursor: 'pointer' }}>
            <input type="radio" name="ce-why" checked={reason === r.key} onChange={() => setReason(r.key)} style={{ marginTop: 3 }} />
            <span><span style={{ fontWeight: 600 }}>{r.label}</span><br /><span style={{ color: 'var(--muted)' }}>{r.line}</span></span>
          </label>
        ))}
      </div>

      <div style={ROW}>
        <div style={LABEL}>Last Day Worked</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ width: 170 }}><DateField value={through} onChange={setThrough} min={review.periodStart} max={ce.today || ''} /></div>
          {through && <span style={{ fontSize: 13 }}>{hoursText(worked)} worked {formatDate(review.periodStart)} - {formatDate(through)}</span>}
        </div>
        {ce.lastWorked && <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>Their last punch was on {formatDate(ce.lastWorked)}.</p>}
      </div>

      <div style={ROW}>
        <div style={LABEL}>How {first} Signs</div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, margin: '0 0 8px', cursor: 'pointer' }}>
          <input type="radio" name="ce-how" checked={how === 'paper'} onChange={() => setHow('paper')} style={{ marginTop: 3 }} />
          <span><span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Printer size={13} /> Print and Sign in Person</span><br />
            <span style={{ color: 'var(--muted)' }}>The PDF opens to print. Once it is signed, HR closes it off as signed on paper - no waiting.</span></span>
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, margin: 0, cursor: 'pointer' }}>
          <input type="radio" name="ce-how" checked={how === 'email'} onChange={() => setHow('email')} style={{ marginTop: 3 }} />
          <span style={{ flex: 1 }}><span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Send size={13} /> Send for Signature</span><br />
            <span style={{ color: 'var(--muted)' }}>Nexus Sign, as usual - to an address they can still open.</span>
            {how === 'email' && (
              <select className="form-input" value={to} onChange={(e) => setTo(e.target.value)} style={{ display: 'block', marginTop: 8, fontSize: 13, width: '100%' }}>
                {ce.personalEmail && <option value={ce.personalEmail}>{ce.personalEmail} (personal, from People)</option>}
                {ce.workEmail && <option value={ce.workEmail}>{ce.workEmail} (work{ce.left ? ' - they may no longer have access' : ''})</option>}
              </select>
            )}
          </span>
        </label>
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

// The panel's words once a time sheet was closed early: who, why, through
// when, and how it is being signed - one sentence and the one next step.
export function ClosedEarlyLine({ review, name, printButton, onResend }) {
  const c = review.closedEarly || {};
  const why = CLOSE_REASONS.find((x) => x.key === c.reason)?.label || 'Closed early';
  return (
    <div data-closed-early style={{ margin: '0 0 10px' }}>
      <p style={{ fontSize: 13, margin: '0 0 8px' }}>
        <span style={{ fontWeight: 700 }}>Closed early</span> by {name(c.by) || 'HR'} on {formatDateTime(c.at)} - {why}, last day worked {formatDate(c.through)}.
        {' '}{formatDate(dayAfter(c.through))} - {formatDate(review.periodEnd)} is locked.
        {c.note ? <span style={{ color: 'var(--muted)' }}> "{c.note}"</span> : null}
      </p>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
        {c.how === 'paper'
          ? <span>Waiting for the signed paper copy.</span>
          : <span>Sent for signature to {c.sentTo}.</span>}
        {printButton}
        {c.how !== 'paper' && onResend && (
          <button type="button" className="secondary-btn" onClick={onResend} style={{ fontSize: 13 }}>Send Again</button>
        )}
      </div>
    </div>
  );
}
