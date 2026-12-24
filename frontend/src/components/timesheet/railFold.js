import { REVIEW_MARK } from './ReviewMark';

// The folded people list (FoldedRail.jsx) on People > Time and on People: whether
// it is folded, and the words under a picture.

// Remembered in this browser, like Full Screen (useFullScreen).
const KEY = 'nx-timesheet-rail';
export function readRailFolded(key = KEY) {
  try { return localStorage.getItem(key) === 'folded'; } catch { return false; }
}
export function saveRailFolded(folded, key = KEY) {
  try { localStorage.setItem(key, folded ? 'folded' : 'open'); } catch { /* private mode */ }
}

// What the tip under a name says: the review state, then what needs fixing.
export function railTip(p) {
  if (p.line) return p.line;   // the People directory words its own (a job title)
  const bits = [];
  const mark = REVIEW_MARK[p.review];
  if (mark) bits.push(mark.text);
  if (p.missing) bits.push(`${p.missing} missing punch${p.missing === 1 ? '' : 'es'}`);
  if (p.exceptions) bits.push(`${p.exceptions} exception${p.exceptions === 1 ? '' : 's'}`);
  return bits.join(' - ');
}
