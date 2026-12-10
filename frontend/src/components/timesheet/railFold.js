import { REVIEW_MARK } from './ReviewMark';

// People > Time's folded people list (FoldedRail.jsx): whether it is folded,
// and the words under a picture.

// Remembered in this browser, like Full Screen (useFullScreen).
const KEY = 'nx-timesheet-rail';
export function readRailFolded() {
  try { return localStorage.getItem(KEY) === 'folded'; } catch { return false; }
}
export function saveRailFolded(folded) {
  try { localStorage.setItem(KEY, folded ? 'folded' : 'open'); } catch { /* private mode */ }
}

// What the tip under a name says: the review state, then what needs fixing.
export function railTip(p) {
  const bits = [];
  const mark = REVIEW_MARK[p.review];
  if (mark) bits.push(mark.text);
  if (p.missing) bits.push(`${p.missing} missing punch${p.missing === 1 ? '' : 'es'}`);
  if (p.exceptions) bits.push(`${p.exceptions} exception${p.exceptions === 1 ? '' : 's'}`);
  return bits.join(' - ');
}
