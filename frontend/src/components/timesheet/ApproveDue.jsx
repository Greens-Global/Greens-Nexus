// The approval deadline, directly under the review panel's approval buttons
// (Neil, 12/02/2026: "add a deadline to approve directly under the time
// sheet approval area"). One quiet line - a clock and words, no pill, no
// box, no colored bar (the 11/17 rule): "Approve by Monday, 11/30/2026 at
// 5:00 PM - 3 days left" in muted ink, "Due today - approve by 5:00 PM so
// payroll has the approved hours" in the warning amber, and the overdue
// part in red. The rule and its setting are the server's
// (timesheet_approve_due.py, Settings > Time & Pay > Time Sheet Approval
// Due); `due` comes only on the approver's payload. Approving late is never
// blocked.
import { Clock } from 'lucide-react';
import { approveDueState, DUE_INK } from '../../lib/approveDue';

export default function ApproveDue({ due, now }) {
  const s = approveDueState(due, now || new Date());
  if (!s) return null;
  const line = { fontSize: 12, margin: '8px 0 0', display: 'flex', alignItems: 'center', gap: 6, lineHeight: 1.45 };
  if (s.tone === 'today') {
    return (
      <p data-approve-due="today" style={{ ...line, color: DUE_INK.today }}>
        <Clock size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
        <span><strong style={{ fontWeight: 600 }}>Due today</strong> - approve by {s.time} so payroll has the approved hours</span>
      </p>
    );
  }
  return (
    <p data-approve-due={s.tone} style={{ ...line, color: DUE_INK.ahead }}>
      <Clock size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span>
        Approve by {s.when}
        {s.tone === 'overdue'
          ? <span style={{ color: DUE_INK.overdue, fontWeight: 600 }}> - {s.left}</span>
          : ` - ${s.left}`}
      </span>
    </p>
  );
}
