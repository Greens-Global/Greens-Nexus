// Match Them (Neil, 12/15/2026: "it should really connect with asset
// management and marry these two modules accurately"). The leases typed before
// a property could be picked, each beside the ONE Asset Management property
// its typed name fits (the server's rule, place_links.lease_fits - plain
// rules, no AI). Nothing is tied until its box is ticked and the button is
// pressed: a fit on the street address starts ticked, a fit on the street
// number alone does not. Each tie is the lease's own save on the server, so a
// lease that cannot be tied comes back with its reason and the rest still save.
import { useMemo, useState } from 'react';
import { api } from '../../api';
import LoadingButton from '../../ui/LoadingButton';
import PlaceLink from '../PlaceLink';
import SidePanel from './SidePanel';
import { addressLine, leaseLabel } from './LeaseProperty';
import { control } from './reportControls';

const quiet = { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 };

/**
 * @param fits     what GET /leasing/property-fits answered: { rows, untied, matched }
 * @param places   the place index (usePlaces()) - the properties this person may open
 * @param onClose  () => void
 * @param onTied   () => void - some leases were tied: read the list again
 */
export default function LeaseMatch({ fits, places, onClose, onTied }) {
  const rows = useMemo(() => (fits?.rows || []).map((r) => ({ ...r, place: places.properties.find((p) => p.id === r.propertyId) || null })).filter((r) => r.place), [fits, places.properties]);
  const [ticked, setTicked] = useState(() => Object.fromEntries(rows.map((r) => [r.id, !!r.sure])));
  const [space, setSpace] = useState(() => Object.fromEntries(rows.map((r) => [r.id, r.space || ''])));
  const [done, setDone] = useState(null);         // { tied, skipped } once sent
  const [error, setError] = useState('');
  const left = rows.filter((r) => !(done?.tied || []).includes(r.id));
  const picked = left.filter((r) => ticked[r.id]);
  const unmatched = Math.max(0, (fits?.untied || 0) - rows.length);
  const why = Object.fromEntries((done?.skipped || []).map((s) => [s.id, s.message]));
  // Two ticked leases that would read the same ("29277 Valley Center Road, Valley Center" twice) need a suite to tell them apart.
  const names = picked.map((r) => leaseLabel(r.place, space[r.id]));
  const twice = new Set(names.filter((n, i) => names.indexOf(n) !== i));

  const send = () => {
    if (!picked.length) return false;
    setError('');
    return api.tieLeaseProperties(picked.map((r) => ({ leaseId: r.id, propertyId: r.propertyId, space: space[r.id] || '' })))
      .then((out) => {
        const tied = [...(done?.tied || []), ...(out?.tied || [])];
        setDone({ tied, skipped: out?.skipped || [] });
        if (out?.tied?.length) onTied();
        if (!out?.tied?.length) return false;
        return undefined;
      })
      .catch((e) => { setError(e?.message || 'Could not tie the leases.'); throw e; });
  };

  return (
    <SidePanel label="Match leases to properties" title="Match Leases to Properties"
      caption="Each lease below was typed by hand. Tick the ones that are at the property shown, and they take its address from Asset Management."
      onClose={onClose}
      footer={(
        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <span style={quiet}>{done?.tied?.length ? `${done.tied.length} ${done.tied.length === 1 ? 'lease' : 'leases'} tied.` : ''}</span>
          <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
            <button data-nx-keeps="" type="button" className="secondary-btn" onClick={onClose}>{done?.tied?.length ? 'Done' : 'Cancel'}</button>
            <LoadingButton onClick={send} disabled={!picked.length} busyLabel="Tying…" doneLabel="Tied">
              {picked.length ? `Tie ${picked.length} ${picked.length === 1 ? 'Lease' : 'Leases'}` : 'Tie Leases'}
            </LoadingButton>
          </span>
        </div>
      )}>
      <div data-testid="lease-match" style={{ display: 'grid', gap: 0 }}>
        {error && <div role="alert" style={{ fontSize: 13, color: 'var(--bad-fg)', paddingBottom: 8 }}>{error}</div>}
        {!left.length && <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>{rows.length ? 'Every lease that matched a property is tied.' : 'No lease typed by hand matches one property in Asset Management.'}</p>}
        {left.map((r) => {
          const label = leaseLabel(r.place, space[r.id]);
          return (
            <div key={r.id} data-testid={`lease-match-${r.id}`} style={{ display: 'grid', gridTemplateColumns: '22px minmax(0, 1fr) 130px', gap: 10, alignItems: 'start', padding: '10px 0', borderTop: '1px solid var(--border-color)' }}>
              <input type="checkbox" id={`match-${r.id}`} checked={!!ticked[r.id]} onChange={(e) => setTicked((t) => ({ ...t, [r.id]: e.target.checked }))} style={{ marginTop: 3 }}
                aria-label={`Tie ${r.typed} to ${r.place.name}`} />
              <div style={{ minWidth: 0 }}>
                <label htmlFor={`match-${r.id}`} style={{ display: 'block', fontSize: 13, fontWeight: 600, cursor: 'pointer', overflowWrap: 'anywhere' }}>{r.typed}</label>
                <div style={quiet}>{r.tenantName || 'Vacant'}</div>
                <div style={{ fontSize: 13, marginTop: 4 }}>
                  <PlaceLink propertyId={r.place.id}>{r.place.name}</PlaceLink>{addressLine(r.place) ? ` - ${addressLine(r.place)}` : ''}
                </div>
                {!r.sure && <div style={{ fontSize: 12, color: 'var(--warn-fg)' }}>Only the street number matches. Check that it is the same place before you tick it.</div>}
                <div style={quiet}>The list will show it as <strong style={{ color: 'var(--text-primary)' }}>{label}</strong>.</div>
                {ticked[r.id] && twice.has(label) && <div style={{ fontSize: 12, color: 'var(--warn-fg)' }}>Another lease ticked here would read the same. Add a suite or unit to tell them apart.</div>}
                {why[r.id] && <div role="status" style={{ fontSize: 12, color: 'var(--bad-fg)' }}>Not tied: {why[r.id]}</div>}
              </div>
              <div>
                <label htmlFor={`match-space-${r.id}`} style={{ ...quiet, display: 'block', fontWeight: 700 }}>Suite or Unit</label>
                <input id={`match-space-${r.id}`} type="text" maxLength={60} value={space[r.id] || ''} placeholder="Ste 200"
                  onChange={(e) => setSpace((s) => ({ ...s, [r.id]: e.target.value }))} style={{ ...control, width: '100%' }} />
              </div>
            </div>
          );
        })}
        {unmatched > 0 && (
          <p style={{ ...quiet, margin: 0, padding: '10px 0 0', borderTop: '1px solid var(--border-color)' }}>
            {unmatched} more {unmatched === 1 ? 'lease has' : 'leases have'} no single match in Asset Management. Open each one and pick its property, or add the property in Asset Management first.
          </p>
        )}
      </div>
    </SidePanel>
  );
}
