// What a deal is about, when it is one of our own places: the property in
// Asset Management and the facility in Operations, each a link. The names
// come from the one record list (GET /records/resolve), so each is read by
// ITS OWN module's rule - a place this person could not open is not named and
// not drawn, and a deal about neither draws nothing at all.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { openRecord } from '../lib/recordKinds';
import { BODY } from './lib';

export default function DealPlaces({ deal }) {
  const refs = [deal.propertyAssetId && `property:${deal.propertyAssetId}`, deal.facilityId && `facility:${deal.facilityId}`].filter(Boolean);
  const key = refs.join(',');
  const [found, setFound] = useState({ key: '', rows: {} });
  useEffect(() => {
    if (!key) return undefined;
    let on = true;
    api.resolveRecords(key.split(',')).then((r) => { if (on) setFound({ key, rows: r?.records || {} }); }).catch(() => { /* a quiet extra: nothing is drawn */ });
    return () => { on = false; };
  }, [key]);
  const rows = found.key === key ? refs.map((ref) => ({ ref, row: found.rows[ref] })).filter((x) => x.row?.title) : [];
  if (!rows.length) return null;
  const where = (ref) => (ref.startsWith('property:') ? 'in Asset Management' : 'in Operations');
  return (
    <p style={{ ...BODY, margin: '10px 0 0' }} data-testid="uw-deal-places">
      One of ours:{' '}
      {rows.map(({ ref, row }, i) => (
        <span key={ref}>
          {i > 0 ? ' and ' : ''}
          <button type="button" className="uw-link" onClick={() => openRecord(ref, row)} title={`Open ${row.title} ${where(ref)}`}>{row.title}</button> {where(ref)}
        </span>
      ))}.
    </p>
  );
}
