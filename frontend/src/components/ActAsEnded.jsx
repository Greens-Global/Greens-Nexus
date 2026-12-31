import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatTime } from '../lib/datetime';
import { timeLeft } from '../lib/actAsEnd';
import LoadingButton from '../ui/LoadingButton';

// Act As is over (Neil, 12/30/2026). The bar is gone, and this stands over the
// page until the person says whose account they are in: the page under it is
// still the employee's, and the server refuses it from here on. Carrying on
// keeps the page as it is, with whatever was being typed.
export default function ActAsEnded({ name, first, expiresAt, onBack, onKeep }) {
  const [error, setError] = useState('');
  const card = useRef(null);
  const main = useRef(null);
  useEffect(() => { main.current?.querySelector('button')?.focus({ preventScroll: true }); }, []);
  const keys = (e) => {
    e.stopPropagation();
    if (e.key !== 'Tab') return;
    const all = [...card.current.querySelectorAll('button:not(:disabled)')];
    const at = all.indexOf(document.activeElement);
    const to = at + (e.shiftKey ? -1 : 1);
    if (at < 0 || to < 0 || to >= all.length) { e.preventDefault(); all.at(e.shiftKey ? -1 : 0)?.focus(); }
  };
  const keep = async () => {
    setError('');
    try { await onKeep(); } catch (e) { setError(e?.message || 'Could not start it again.'); throw e; }
  };
  // Ended from another tab, it did not reach its time.
  const at = timeLeft(expiresAt).over ? ` at ${formatTime(expiresAt)}` : '';
  return createPortal(
    <div className="nx-actas-over" role="presentation" data-nx-noguard="" onKeyDown={keys}>
      <div ref={card} className="nx-actas-card" role="alertdialog" aria-modal="true" aria-labelledby="nx-actas-over-title" aria-describedby="nx-actas-over-text">
        <h2 id="nx-actas-over-title">Act As Has Ended</h2>
        <p id="nx-actas-over-text">Your time as <b>{name}</b> ended{at}. Nothing more can be saved as {first}. Carry on and this page stays as you left it, or go back to your own account.</p>
        {error && <p className="is-bad" role="alert">{error}</p>}
        <div className="nx-actas-card-acts">
          <LoadingButton className="secondary-btn" onClick={keep} busyLabel="Starting…" doneLabel="Started">Keep Acting As {first}</LoadingButton>
          <span ref={main}><button type="button" className="primary-btn" onClick={onBack}>Back To My Account</button></span>
        </div>
      </div>
    </div>, document.body);
}
