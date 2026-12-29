// Edit Letter (Pranshu, 12/29/2026): the words of an offer or raise letter, in
// the editor every document uses. Save makes it the letter every new one is
// made from; the name, role, date and pay stay filled in by Nexus.
import { useMemo, useRef } from 'react';
import { api } from '../../api';
import OwnWordingBuilder from './OwnWordingBuilder';

export default function EditLetter({ templateId, onSaved, onClose, toastOk }) {
  const version = useRef(0);
  const doc = useMemo(() => ({ documentId: templateId }), [templateId]);
  const letter = useMemo(() => ({
    read: (_event, id) => api.getLetter(id).then((d) => { version.current = d.version; return d; }),
    write: (_event, id, content) => api.saveLetter(id, content, version.current),
  }), []);
  return <OwnWordingBuilder doc={doc} letter={letter} onSaved={onSaved} onClose={onClose} toastOk={toastOk} />;
}
