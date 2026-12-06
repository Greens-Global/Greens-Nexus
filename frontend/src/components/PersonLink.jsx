// A person's name that opens their card (One Person, Neil, 12/05/2026) - the
// Contact Directory's own card, the one header search opens. The words keep
// the look of the line they sit in; hover underlines. It is a link only once
// the Nexus People list (the pickers' own cached list) says this email is a
// person the viewer can look up - an outside contact, a guest, a name with no
// email and a list that did not load are the plain words, so a screen can
// always render it.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { openContact } from '../lib/contactNav';

export default function PersonLink({ email, children, title, style }) {
  const em = String(email || '').trim().toLowerCase();
  const [known, setKnown] = useState(false);
  useEffect(() => {
    setKnown(false);
    if (!em) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getPeopleDirectory?.())
      .then((rows) => { if (live) setKnown((Array.isArray(rows) ? rows : []).some((r) => !r.external && String(r.email || '').toLowerCase() === em)); })
      .catch(() => { /* no list, plain words */ });
    return () => { live = false; };
  }, [em]);
  if (!known) return <>{children}</>;
  return (
    <button type="button" className="nx-place-link" style={style} title={title || 'Open their contact card'}
      onClick={(e) => { e.stopPropagation(); openContact(em); }}>
      <span className="nx-place-link-text">{children}</span>
    </button>
  );
}
