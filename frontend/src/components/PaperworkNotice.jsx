// Hiring paperwork not done (Neil, 12/18/2026: "that same message should come
// up in the time card ... you cannot get paid until it is actually done").
// One line, in plain words, from the ONE rule on the server (hr_paperwork.py):
//   <PaperworkNotice />            the signed-in person's own - on Time Clock
//   <PaperworkNotice email="..."/> HR's, on that person's Time Sheet
// Nothing is drawn when it is done, when the load fails, or for someone hired
// before Nexus sent packets - it never blocks the page it sits on.
import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { api } from '../api';

const MINE = {
  intake: 'Open the email we sent you and fill in your details.',
  sent: 'Your documents are waiting for your signature.',
  declined: 'It was declined - please talk to HR.',
  expired: 'Your link expired - ask HR to send it again.',
};

export default function PaperworkNotice({ email = '' }) {
  const [st, setSt] = useState(null);
  useEffect(() => {
    let alive = true;
    (email ? api.getPaperworkOf(email) : api.getMyPaperwork())
      .then(r => { if (alive) setSt({ for: email, ...(r || {}) }); })
      .catch(() => {});                 // a quiet extra: the page it sits on does not depend on it
    return () => { alive = false; };
  }, [email]);

  const hr = !!email;
  // An answer for the person shown before (HR stepping through Time Sheets) is never shown for the next one.
  if (!st || st.for !== email || (hr ? !st.line : !st.pending)) return null;
  return (
    <div role="status" data-paperwork-notice="" style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap', fontSize: 13, lineHeight: 1.5, margin: '0 0 12px' }}>
      <AlertTriangle size={15} aria-hidden="true" style={{ color: 'hsl(var(--color-yellow))', flexShrink: 0, marginTop: 2 }} />
      <span style={{ flex: '1 1 320px', minWidth: 0 }}>
        {hr ? <><b>{st.line}.</b> Hold their pay until it is signed.</>
          : <><b>Your hiring paperwork is not finished - you can&apos;t be paid until it is.</b>{' '}
            {MINE[st.status] || 'HR is finishing it - there is nothing for you to do right now.'}</>}
      </span>
      {!hr && st.link && <a className="primary-btn" href={st.link} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, textDecoration: 'none' }}>Finish My Paperwork</a>}
    </div>
  );
}
