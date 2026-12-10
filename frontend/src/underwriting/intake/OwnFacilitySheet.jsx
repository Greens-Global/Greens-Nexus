// One of OUR OWN facilities, picked from what the person has in Operations
// (backend/routers/underwriting_own.py). An expansion, a conversion or a look
// again at a property we already run starts from the units that exist today
// and what tenants pay - by size and type, never a tenant. Used to start a
// deal (the Deals page) and to bring a facility into one (its Received tab).
// The list is Operations' to give: someone with no way into Operations is
// never shown this sheet.
import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Modal } from '../../tasks/components';
import { FS } from '../../lib/typeScale';
import { BODY, HINT, day, plural } from '../lib';

/** "412 units, 371 rented (90%) - CA - Operations as of 12/08/2026" */
export function facilityWords(f) {
  const share = f.units ? Math.round((100 * f.rented) / f.units) : null;
  return [
    f.units ? `${plural(f.units, 'unit')}, ${f.rented.toLocaleString('en-US')} rented${share === null ? '' : ` (${share}%)`}` : 'No units in Operations yet',
    f.state, f.asOf ? `Operations as of ${day(f.asOf)}` : '',
  ].filter(Boolean).join(' - ');
}

export default function OwnFacilitySheet({ title = 'One of Our Facilities', lead, facilities, mineId = '', busyId = '', onPick, onClose }) {
  const [q, setQ] = useState('');
  const rows = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = facilities.filter((f) => words.every((w) => `${f.name} ${f.state}`.toLowerCase().includes(w)));
    return [...hit.filter((f) => f.id === mineId), ...hit.filter((f) => f.id !== mineId)];
  }, [facilities, q, mineId]);
  return (
    <Modal title={title} onClose={onClose} saveText={null} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>}>
      <div data-testid="uw-own-sheet">
        <p style={{ ...BODY, fontSize: FS.read, margin: '0 0 10px', maxWidth: 720 }}>{lead}</p>
        {facilities.length > 8 && (
          <div style={{ position: 'relative', maxWidth: 360, marginBottom: 8 }}>
            <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 10, top: 10, color: 'var(--muted)' }} />
            <input className="form-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search facilities" aria-label="Search facilities" style={{ paddingLeft: 30 }} />
          </div>
        )}
        <div role="list" aria-label="Facilities" className="nx-fill">
          {rows.map((f) => (
            <button key={f.id} type="button" role="listitem" className="uw-pick-row" disabled={!!busyId || !f.units} onClick={() => onPick(f)} data-testid="uw-own-row">
              <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>
                {f.name}{f.id === mineId ? <span style={{ ...HINT, fontWeight: 400 }}> - this deal's facility</span> : null}
              </span>
              <span style={{ ...HINT, display: 'block' }}>{busyId === f.id ? 'Reading Operations...' : facilityWords(f)}</span>
            </button>
          ))}
          {!rows.length && <div style={{ ...HINT, fontSize: FS.body, padding: '16px 0' }}>No facility matches that.</div>}
        </div>
      </div>
    </Modal>
  );
}
