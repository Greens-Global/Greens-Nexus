// Used By (shared computers, 12/11/2026): who was on one company computer on
// a day, clock-in to clock-out - backend computer_usage.py. The same person
// back at the same PC is one row; someone who took the PC over closes the
// row before it ("Closed Automatically"). History starts with the release.
import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { api } from '../../api';
import { Modal, DateField, Avatar } from '../../tasks/components';
import { formatDate, formatTime } from '../../lib/datetime';
import { formatHMWords } from '../../lib/hoursText';
import { LoadingState } from '../AsyncState';

// Today as YYYY-MM-DD on this computer's clock (not UTC).
export function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftDay(day, by) {
  const [y, m, d] = day.split('-').map(Number);
  return localDay(new Date(y, m - 1, d + by));
}

// Server times are UTC without a zone mark.
const utc = (at) => (at ? `${at.slice(0, 19)}Z` : '');

export default function ComputerUsedBy({ device, onClose, onOpenShots }) {
  const [day, setDay] = useState(localDay);
  const [rows, setRows] = useState(null);     // null loading, false failed
  useEffect(() => {
    let live = true;
    setRows(null);
    api.timeAgentDeviceUsage(device.id, day)
      .then(r => { if (live) setRows(r.sessions || []); })
      .catch(() => { if (live) setRows(false); });
    return () => { live = false; };
  }, [device.id, day]);

  const today = localDay();
  const arrow = { background: 'none', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer',
    padding: '5px 7px', display: 'inline-flex', alignItems: 'center', color: 'var(--ink)' };
  return (
    <Modal title={`${device.deviceName || device.label || 'Computer'} - Used By`} onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <button type="button" style={arrow} onClick={() => setDay(d => shiftDay(d, -1))} aria-label="Previous Day"><ChevronLeft size={14} /></button>
        <DateField value={day} onChange={(v) => { if (v) setDay(v); }} title="Day" />
        <button type="button" style={{ ...arrow, opacity: day >= today ? 0.4 : 1 }} disabled={day >= today}
          onClick={() => setDay(d => shiftDay(d, 1))} aria-label="Next Day"><ChevronRight size={14} /></button>
      </div>
      {rows === null ? <LoadingState compact /> : rows === false ? (
        <div style={{ fontSize: 13, color: 'var(--dk-red-ink, #b91c1c)' }}>Couldn't load who used this computer. Try again in a moment.</div>
      ) : rows.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>
          Nobody clocked in on this computer on {formatDate(day)}.
        </div>
      ) : rows.map(r => (
        <div key={`${r.email}-${r.start}`} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderBottom: '1px solid var(--line)' }}>
          <Avatar email={r.email} name={r.name} size={28} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>{r.name}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
              {formatTime(utc(r.start))} - {r.end ? formatTime(utc(r.end)) : <span style={{ color: 'hsl(var(--color-green))', fontWeight: 600 }}>Still Clocked In</span>}
              {' · '}{formatHMWords(r.minutes)}
              {r.autoClosed && <> · <span style={{ color: 'var(--dk-amber-ink, #a16207)' }}>Closed Automatically</span></>}
            </div>
          </div>
          {r.screenshots > 0 && onOpenShots && (
            <button type="button" onClick={() => onOpenShots(r.email, day)}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'hsl(var(--color-green))', fontSize: 12, fontWeight: 600, flexShrink: 0 }}>
              {r.screenshots} Screenshot{r.screenshots === 1 ? '' : 's'}
            </button>
          )}
        </div>
      ))}
      <p style={{ margin: '14px 0 0', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
        A session starts when someone clocks in on this computer (or comes back from a break here) and ends at their
        clock-out. People exempt from monitoring are not listed.
      </p>
    </Modal>
  );
}
