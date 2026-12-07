// A place's name that opens its property (One Place, Neil, 12/05/2026). The
// words keep the look of the line they sit in - the same color and weight -
// with a small arrow after them; hover underlines. With no `propertyId` (the
// place is not connected, or is not this person's to open - lib/placeIndex.js)
// it is the plain words, so a screen can always render it.
import { ArrowUpRight } from 'lucide-react';
import { openPlace } from '../lib/placeIndex';

export default function PlaceLink({ propertyId, children, title, onOpen, style }) {
  if (!propertyId) return <>{children}</>;
  return (
    <button type="button" className="nx-place-link" style={style}
      title={title || 'Open this property in Asset Management'}
      onClick={(e) => { e.stopPropagation(); onOpen?.(); openPlace(propertyId); }}>
      <span className="nx-place-link-text">{children}</span>
      <ArrowUpRight size={12} aria-hidden="true" />
    </button>
  );
}
