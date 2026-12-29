import { useState } from 'react';
import { Link2, CheckCircle, AlertTriangle, ExternalLink, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../api';
import { metersBetween, googleMapsUrl } from '../lib/addressSearch';
import { Spinner } from './AsyncState';
import { formatDistance } from '../lib/distance';

// A location from its Google Maps link (Pranshu, Sep 30). The address search
// (OpenStreetMap) misses or misplaces many US addresses, so HR can paste the
// building's Google Maps link - or its coordinates - instead. The API reads
// the PLACE's own point out of the link (never the map view's centre, which
// can be hundreds of metres off) and opens short share links itself, so the
// geofence sits exactly where Google Maps shows the building. Since Oct 1 it
// is the ONLY way to place a location, and the API also returns the address
// the link points at, written the US way (site_address.py), plus a business
// name when the link names one - the form fills both from it.

const PRECISION = {
  place:       { ok: true,  label: 'Exact Place',   note: 'Taken from the place pinned in the link.' },
  pin:         { ok: true,  label: 'Exact Point',   note: 'Taken from the dropped pin in the link.' },
  coordinates: { ok: true,  label: 'Exact Point',   note: 'Taken from the coordinates you pasted.' },
  view:        { ok: false, label: 'Map View Only', note: 'This link only says where the map was looking, not a pinned place. Make sure the pin is on the building - or in Google Maps click the building first, then copy the link.' },
};
const FAR_MOVE_M = 1000;
const distText = (m) => formatDistance(m);   // miles / feet (lib/distance.js)

// `resolve` reads the link: the work-site route by default; Construction, the
// shift popup and Asset Management pass their own (same reader, their own
// permission). `searchFor` - an address typed instead of a link - offers
// "Find It in Google Maps", so a typed address turns into a link in two
// clicks (Neil, 12/02/2026: Google Maps is the first and best way in).
export default function WorkSiteLinkPanel({ foldHelp = false, link, point, savedPoint, onResolved, resolve: read = api.resolveWorkSiteLink, what = 'building', searchFor = '' }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [help, setHelp] = useState(!link && !foldHelp);

  async function resolve(value) {
    const v = (value ?? text).trim();
    if (!v || busy) return;
    setBusy(true); setError('');
    try {
      const r = await read(v);
      onResolved({ link: v, point: { lat: r.lat, lng: r.lng, precision: r.precision, label: r.label || '',
        address: r.address || '', placeName: r.placeName || '', url: r.url || '' } });
      setText(''); setHelp(false);
    } catch (e) {
      setError(e?.message || 'Could not read that link.');
    } finally { setBusy(false); }
  }

  const meta = point ? (PRECISION[point.precision] || PRECISION.coordinates) : null;
  const moved = point && savedPoint ? metersBetween(savedPoint, [point.lat, point.lng]) : 0;

  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        <div style={{ position: 'relative', flex: 1 }}>
          <Link2 size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
          <input className="form-input" style={{ width: '100%', paddingLeft: 28, fontSize: 13 }} value={text}
            aria-label="Google Maps link or coordinates"
            placeholder={link ? 'Paste a new Google Maps link to move this location' : `Paste the Google Maps link of the ${what}`}
            onChange={e => { setText(e.target.value); setError(''); }}
            onPaste={e => { const v = e.clipboardData?.getData('text'); if (v && v.trim()) { e.preventDefault(); setText(v.trim()); resolve(v); } }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); resolve(); } }} />
        </div>
        <button type="button" className="secondary-btn" onClick={() => resolve()} disabled={busy || !text.trim()}
          style={{ padding: '0 12px', display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
          {busy ? <Spinner size={14} /> : <Link2 size={14} />} Use Link
        </button>
      </div>
      <p style={{ fontSize: 11, color: 'var(--muted)', margin: '4px 0 0' }}>Paste with Ctrl+V - it is read right away.</p>
      {!point && searchFor.trim() && (
        <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0', lineHeight: 1.45 }}>
          <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(searchFor.trim())}`} target="_blank" rel="noreferrer"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--wk-brand-ink, #2b45e1)', fontWeight: 600 }}>
            Find It in Google Maps <ExternalLink size={11} />
          </a>{' '}- click the {what}, then Share - Copy link, and paste the link here.
        </p>
      )}

      {error && (
        <div role="alert" style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 12, color: 'hsl(var(--color-red))', margin: '8px 0 0', lineHeight: 1.45 }}>
          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} /> <span>{error}</span>
        </div>
      )}

      {point && meta && (
        // A state is words in their own color, never a box or a pill (Neil, 11/17/2026).
        <div data-testid="link-result" style={{ marginTop: 8, fontSize: 13 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 600, color: meta.ok ? 'hsl(var(--color-green))' : 'var(--dk-amber-ink, #b45309)' }}>
              {meta.ok ? <CheckCircle size={13} /> : <AlertTriangle size={13} />} {meta.label}
            </span>
            {(point.placeName || point.address) && (
              <span style={{ fontWeight: 600, color: 'var(--ink)' }}>
                {point.placeName}{point.placeName && point.address ? ' - ' : ''}{point.address}
              </span>
            )}
          </div>
          <div style={{ color: 'var(--muted)', marginTop: 4, lineHeight: 1.45 }}>
            {meta.note} <span style={{ fontVariantNumeric: 'tabular-nums' }}>{point.lat.toFixed(6)}, {point.lng.toFixed(6)}</span>
          </div>
          <a href={googleMapsUrl(point.lat, point.lng)} target="_blank" rel="noreferrer"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginTop: 5, fontSize: 12, color: 'var(--wk-brand-ink, #2b45e1)', fontWeight: 600 }}>
            Check This Point in Google Maps <ExternalLink size={11} />
          </a>
          {savedPoint && moved >= 25 && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: 6, fontSize: 12, color: moved >= FAR_MOVE_M ? 'hsl(var(--color-red))' : 'var(--dk-amber-ink, #b45309)', fontWeight: moved >= FAR_MOVE_M ? 700 : 500 }}>
              <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>This moves the location {distText(moved)} from where it is saved now.{moved >= FAR_MOVE_M ? ' Make sure it is the right building before saving.' : ''}</span>
            </div>
          )}
        </div>
      )}

      <button type="button" onClick={() => setHelp(h => !h)} aria-expanded={help}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginTop: 8, padding: 0, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>
        {help ? <ChevronDown size={13} /> : <ChevronRight size={13} />} How to Copy the Link
      </button>
      {help && (
        <ol style={{ margin: '6px 0 0', paddingLeft: 20, fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
          <li>Open <a href="https://www.google.com/maps" target="_blank" rel="noreferrer" style={{ color: 'var(--wk-brand-ink, #2b45e1)' }}>Google Maps</a> and search the address.</li>
          <li>Click the building (or the spot where people punch in) so a red pin shows on it.</li>
          <li>Click <b>Share</b> - <b>Copy link</b>, then paste it here.</li>
          <li>Or right-click the exact spot and click the coordinates at the top of the menu to copy them.</li>
        </ol>
      )}
    </div>
  );
}
