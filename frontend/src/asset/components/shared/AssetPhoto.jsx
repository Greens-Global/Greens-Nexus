// An asset's picture wherever a list shows one: the photo, or - with none on file, or one that
// does not load - the asset's own icon on the quiet tile. Never an empty white box and never the
// browser's broken-picture mark (12/27/2026).
import { useState } from 'react';
import { Truck, Wrench } from 'lucide-react';
import { typeIcon } from '../../lib/portfolioCards.js';
import { inferAssetKind } from '../../lib/vehicleFields.js';

const iconOf = (asset) => {
  const kind = asset ? inferAssetKind(asset) : 'property';
  return kind === 'vehicle' ? Truck : kind === 'equipment' ? Wrench : typeIcon(asset || {});
};

export const photoOf = (a) => {
  const first = a && Array.isArray(a.images) ? a.images[0] : '';
  const src = (first && (typeof first === 'string' ? first : first.url)) || (a && a.image) || '';
  return typeof src === 'string' ? src : '';
};

/** The <img> or the icon - it fills the frame its caller draws (`className` / `style`). */
export function AssetPhoto({ asset, className = '', style, size = 16, contain = false }) {
  const src = photoOf(asset);
  const [failed, setFailed] = useState('');
  const show = src && failed !== src;
  const Icon = iconOf(asset);
  return (
    <span className={`${className}${show ? '' : ' is-empty'}`} aria-hidden="true" style={{ ...style, ...(show && contain ? { background: '#fff' } : null) }}>
      {show
        ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(src)} style={contain ? { objectFit: 'contain' } : undefined} />
        : <Icon size={size} strokeWidth={1.6} />}
    </span>
  );
}
