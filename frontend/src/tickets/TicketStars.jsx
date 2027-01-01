import { useId, useState } from 'react';
import { Star } from 'lucide-react';
import { NX } from '../tasks/theme';

/** One to five stars, each a real radio button under its star: Tab reaches
 *  them and the arrow keys move, where the bare icons took a mouse only.
 *  `children(shown)`: the words beside them, for the star pointed at or picked. */
export default function TicketStars({ rating = 0, onRate, size = 22, label, children = null }) {
  const name = useId();
  const [hover, setHover] = useState(0);
  const shown = hover || rating;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }} onMouseLeave={() => setHover(0)}>
      <div role="radiogroup" aria-label={label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {[1, 2, 3, 4, 5].map((n) => (
          <label key={n} className="tks-star" onMouseEnter={() => setHover(n)}>
            <input type="radio" name={name} className="nx-sr" checked={rating === n} onChange={() => onRate(n)} aria-label={`${n} star${n > 1 ? 's' : ''}`} />
            <Star size={size} aria-hidden="true" style={{ color: shown >= n ? NX.amber : NX.border, fill: shown >= n ? NX.amber : 'none' }} />
          </label>
        ))}
      </div>
      {children?.(shown)}
    </div>
  );
}
