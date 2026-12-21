import { useEffect, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField, TimeField } from '../tasks/components';
import BodModal from './BodModal';
import { formatTime, formatDate } from '../lib/datetime';

// Schedule Punch Out - a PRIVATE feature (Pranshu, 12/01/2026; the server is
// scheduled_punch_out.py). /timeclock/status carries `scheduledOut` only for
// its three people, so for everyone else this renders nothing. Pick a date
// and time, write the End of Day as usual, and the server holds both until
// then: it punches out at that time and posts the message to Teams.

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Server times are UTC without a zone marker.
const utc = (s) => new Date(/Z|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`);

// Kept off a shared screen (Sagar, 12/17/2026): a page cannot tell it is being
// screen-shared, so the button and the "scheduled for" line show only WHILE
// Option (Alt on Windows) is held. Letting go, or leaving the window, hides
// them again; the picker and the End of Day stay open once started. A touch
// screen with no keyboard has no Option key, so it shows as before.
const touchOnly = () => typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none)').matches;

function useOptionHeld(on) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) return undefined;
    const down = (e) => {
      if (e.key !== 'Alt') return;
      e.preventDefault();          // Windows: a bare Alt would otherwise move focus to the browser menu
      setHeld(true);
    };
    const up = (e) => { if (e.key === 'Alt') { e.preventDefault(); setHeld(false); } };
    const off = () => setHeld(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', off);
    document.addEventListener('visibilitychange', off);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', off);
      document.removeEventListener('visibilitychange', off);
    };
  }, [on]);
  return on && held;
}

export default function SchedulePunchOut({ status, onChanged, toast }) {
  const [pick, setPick] = useState(null);   // { date, time } while choosing
  const [at, setAt] = useState(null);       // the chosen Date while the End of Day is written
  const [busy, setBusy] = useState(false);
  const so = status?.scheduledOut;
  const held = useOptionHeld(!!so);
  if (!so) return null;
  const shown = held || touchOnly();

  if (so.at) {
    const t = utc(so.at);
    const cancel = async () => {
      setBusy(true);
      try { await api.timeCancelScheduledOut(); toast(true, 'Scheduled punch out cancelled.'); }
      catch (e) { toast(false, e?.message || 'Could not cancel - try again.'); }
      setBusy(false);
      onChanged();
    };
    if (!shown && !busy) return null;
    return (
      <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', width: '100%' }}>
        Punch out scheduled for {formatTime(t)} on {formatDate(t)} -{' '}
        <button type="button" onClick={cancel} disabled={busy}
          style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontWeight: 600, color: 'hsl(var(--color-red))' }}>
          Cancel
        </button>
      </p>
    );
  }

  if (!(status.allowed || []).includes('out')) return null;
  const open = () => {
    const d = new Date(Date.now() + 60 * 60000);
    d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
    setPick({ date: dayKey(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` });
  };
  const next = () => {
    const d = new Date(`${pick.date}T${pick.time}:00`);   // local time
    if (!(d.getTime() > Date.now() + 60000)) { toast(false, 'Pick a time in the future.'); return; }
    setPick(null);
    setAt(d);
  };

  return (
    <>
      {(shown || pick || at) && (
        <button type="button" className="secondary-btn" onClick={open}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <CalendarClock size={15} /> Schedule Punch Out
        </button>
      )}
      {pick && (
        <Modal title="Schedule Punch Out" onClose={() => setPick(null)} placement="center" width={420} minHeight="auto"
          footer={(close) => (
            <>
              <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>
              <button type="button" className="primary-btn" onClick={next} disabled={!pick.date || !pick.time}>Next</button>
            </>
          )}>
          <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--muted)' }}>
            When should Nexus punch you out and post your End of Day to Teams?
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <DateField value={pick.date} noPast onChange={(date) => setPick((p) => ({ ...p, date }))} />
            <TimeField value={pick.time} step={5} ariaLabel="Punch out time" onChange={(time) => setPick((p) => ({ ...p, time }))} />
          </div>
        </Modal>
      )}
      {at && (
        <BodModal mode="eod" scheduleAt={at}
          onSent={() => { setAt(null); onChanged(); }} onClose={() => setAt(null)}
          toastOk={(t) => toast(true, t)} toastErr={(t) => toast(false, t)} />
      )}
    </>
  );
}
