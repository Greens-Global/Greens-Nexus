// An asset's Google Maps link (Neil, 12/02/2026: "google maps should be the main driver
// here" - for a property's address and a vehicle's or a machine's home base alike). The
// shared panel (components/WorkSiteLinkPanel.jsx, the same one HR Work Sites, Construction
// and Shifts use) reads the link through the asset route; what is kept is the FULL link a
// short share link opens to, so the server reads the exact point again on every save with
// no network (backend/asset_geocode.py place_from_link). The address the link names fills an
// empty address by itself and is only OFFERED over one already typed - never overwritten.

import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import WorkSiteLinkPanel from '../../../components/WorkSiteLinkPanel.jsx';
import { api } from '../../../api.js';

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const LINK_BTN = { border: 'none', background: 'none', padding: 0, fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-green))', cursor: 'pointer' };

/**
 * @param link           the link on file (or in the draft)
 * @param savedPoint     where the asset is pinned now, [lat, lng] - a far move is called out
 * @param searchFor      the typed address, for "Find It in Google Maps" while there is no link
 * @param what           'property' | 'home base'
 * @param currentAddress the address now in the form
 * @param onLink         (link, point) => void - the link to keep and what it read
 * @param onUseAddress   (address) => void - the link's address, written the US way
 * @param onClear        () => void - Remove Link
 * @param badLinkWhy     the server's reason the link on file cannot be read, if it cannot
 */
export function AssetMapLinkField({ link = '', savedPoint = null, searchFor = '', what = 'property', currentAddress = '', onLink, onUseAddress, onClear, badLinkWhy = '' }) {
  const [point, setPoint] = useState(null);
  const [offer, setOffer] = useState('');

  const resolved = ({ link: typed, point: pt }) => {
    setPoint(pt);
    onLink(pt.url || typed, pt);
    if (pt.address && !String(currentAddress || '').trim()) {
      onUseAddress(pt.address);
      setOffer('');
    } else {
      setOffer(pt.address && norm(pt.address) !== norm(currentAddress) ? pt.address : '');
    }
  };

  return (
    <div data-testid="asset-map-link">
      <WorkSiteLinkPanel foldHelp link={link} point={point} savedPoint={savedPoint} what={what} searchFor={link ? '' : searchFor}
        resolve={api.resolveAssetLink} onResolved={resolved} />
      {offer && (
        <div style={{ fontSize: 13, marginTop: 6, lineHeight: 1.45 }}>
          Google Maps names this address: <strong>{offer}</strong>{' '}
          <button type="button" style={LINK_BTN} onClick={() => { onUseAddress(offer); setOffer(''); }}>Use This Address</button>
        </div>
      )}
      {link && !point && (
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', fontSize: 12, marginTop: 6, lineHeight: 1.45 }}>
          {badLinkWhy ? (
            <span role="status" style={{ display: 'inline-flex', gap: 5, alignItems: 'flex-start', color: 'var(--dk-amber-ink, #b45309)' }}>
              <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
              <span>The link on file can&apos;t be read, so the address places the pin. {badLinkWhy}</span>
            </span>
          ) : <span style={{ color: 'var(--text-secondary)' }}>A Google Maps link is on file.</span>}
          {onClear && <button type="button" style={LINK_BTN} onClick={() => { onClear(); setOffer(''); }}>Remove Link</button>}
        </div>
      )}
    </div>
  );
}
