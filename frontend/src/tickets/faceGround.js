// The desk's calm initials grounds (Neil, 12/05/2026: "premium UI"; see
// Face.jsx), picked by a stable hash so a person keeps one color on the list
// and inside the ticket (12/12/2026). Ten muted grounds, each clearing 4.5:1
// under white initials.
const GROUNDS = ['#16305c', '#2f7d6b', '#6b5fb5', '#3d6fb0', '#a2623c', '#3f7d3e', '#84692c', '#a8527c', '#93508f', '#a85432'];

export function groundFor(key = '') {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return GROUNDS[h % GROUNDS.length];
}
