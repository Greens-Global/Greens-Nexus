// A person on the desk's lists (Neil, 12/05/2026: "premium UI"): their photo
// when People has one, else their initials on a CALM ground. The shared
// Avatar's grounds are bright on purpose (a task board at a glance); on a
// list where red means late and green means new, a red or orange circle
// beside every other name says something that is not true. Eight muted
// grounds, each clearing 4.5:1 under white initials, picked by the same
// stable hash so a person keeps one color everywhere on the desk.
import { usePhotoMap } from '../lib/peoplePhotos';
import { initialsOf } from '../tasks/theme';

const GROUNDS = ['#16305c', '#2f7d6b', '#6b5fb5', '#3d6fb0', '#a2623c', '#3f7d3e', '#84692c', '#a8527c', '#93508f', '#a85432'];

function groundFor(key = '') {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return GROUNDS[h % GROUNDS.length];
}

export default function Face({ email = '', name = '', size = 34 }) {
  const photos = usePhotoMap();
  const label = name || email || '';
  const photo = email ? photos[String(email).toLowerCase()] : '';
  const box = { width: size, height: size, borderRadius: '50%', flexShrink: 0 };
  if (photo) return <img src={photo} alt="" data-avatar="" style={{ ...box, objectFit: 'cover', display: 'inline-block' }} />;
  return (
    <span aria-hidden="true" data-avatar="" style={{
      ...box, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      background: groundFor(String(email || label).toLowerCase()), color: '#fff',
      fontSize: size >= 34 ? 13 : size >= 28 ? 12 : 11, fontWeight: 600, letterSpacing: '0.01em',
    }}>{initialsOf(label)}</span>
  );
}
