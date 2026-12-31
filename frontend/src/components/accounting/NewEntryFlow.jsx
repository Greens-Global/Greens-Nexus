// What the top bar's shortcuts open (NewEntryShortcut.jsx): a new entry in the
// ONE editor. Somebody with entries they have not finished is shown them first,
// so the same entry is not started twice.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText, Plus } from 'lucide-react';
import { api } from '../../api';
import { formatDate } from '../../lib/datetime';
import { Modal } from '../../tasks/components';
import { dialog } from '../../ui/dialog';
import { ModalLoading } from '../AsyncState';
import { EntryEditorSheet } from './entryEditor/EntryEditor';
import { ENTRIES_CHANGED, draftWords } from './newEntry';

const changed = () => window.dispatchEvent(new CustomEvent(ENTRIES_CHANGED));

export default function NewEntryFlow({ onDone }) {
  const [drafts, setDrafts] = useState(null);     // their unfinished entries, asked about
  const [fresh, setFresh] = useState(null);       // the entry being written
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; });
  useEffect(() => {
    let alive = true;
    const stop = (title, words) => { if (alive) { done.current(); dialog.alert(words, { title }); } };
    api.entryDrafts().then((d) => {
      if (!alive) return;
      if (!d?.may) stop('You Cannot Post Entries', 'Only people with Post To Intacct in Roles & Access can write a journal entry.');
      else if (d.drafts?.length) setDrafts(d.drafts);
      else setFresh({ journal: '' });
    }).catch((e) => stop('The Entry Could Not Be Opened', e?.message || 'Try again in a minute.'));
    return () => { alive = false; };
  }, []);
  if (fresh) return <EntryEditorSheet fresh={fresh} backTo="Where You Were" onClose={() => { onDone(); changed(); }} onLeft={changed} onPosted={changed} />;
  if (!drafts) return createPortal(<ModalLoading />, document.body);
  return createPortal(
    <Modal title="Finish One You Started?" placement="center" width={520} onClose={onDone} noguard
      footer={<div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}><button type="button" className="primary-btn" onClick={() => setFresh({ journal: '' })}><Plus size={15} aria-hidden="true" /> Start a New One</button></div>}>
      <ul className="je-mine">
        {drafts.map((d) => (
          <li key={d.id}><button type="button" onClick={() => setFresh({ draftId: d.id })}><FileText size={16} aria-hidden="true" />
            <span><b>{d.description || 'Entry with no description'}</b><small>{draftWords(d, formatDate)}</small></span></button></li>
        ))}
      </ul>
    </Modal>, document.body);
}
