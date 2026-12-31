import { useCallback, useEffect, useState } from 'react';
import { BookOpen, Copy, FileText } from 'lucide-react';
import { api } from '../../../api';
import { formatDate } from '../../../lib/datetime';
import { useIsMobile } from '../../../lib/useIsMobile';
import NewButton from '../../NewButton';
import { EntryEditorSheet } from './EntryEditor';
import { money } from './entryModel';

// "+ New" for a journal entry (Neil, 12/24/2026), where the entries are: Manual
// Journal Entries and each journal's own page. Only for the people who may
// push, on a computer; one they started and have not posted is under it.
export default function NewEntryButton({ journal = '', backTo, onPosted, onLeft = null, draftId = '', templates = null }) {
  const phone = useIsMobile('(max-width: 640px)');
  const [mine, setMine] = useState(null);
  const [fresh, setFresh] = useState(() => (draftId ? { draftId } : null));     // `draftId`: a bell's way back to it
  const read = useCallback(() => { onLeft?.(); return Promise.resolve(api.entryDrafts?.()).then((d) => setMine(d || null)).catch(() => setMine(null)); }, [onLeft]);
  useEffect(() => { if (!phone) read(); }, [phone, read]);
  // A journal the bills, checks and sales write by themselves takes no entry by hand.
  if (phone || !mine?.may || (journal && !mine.journals?.includes(journal))) return null;
  const drafts = mine.drafts || [];
  // On the Journal Entries page the drafts and templates are already on screen, so the menu is ways to start.
  const items = [{ key: 'new', label: 'Journal Entry', hint: 'Type it, or paste it from Excel', Icon: BookOpen },
    ...(templates ? templates.slice(0, 6).map((t, i) => ({ key: `t:${t.id}`, label: t.name, hint: `From your template, ${t.lines} lines on ${t.journal}`, Icon: Copy, sep: !i })) : []),
    ...(templates ? [] : drafts).map((d, i) => ({ key: d.id, label: d.description || 'Entry with no description', hint: `${d.state === 'check' ? 'Check it in Intacct' : d.state === 'posting' ? 'Being posted to Intacct now' : 'Your draft, not posted'}, ${money(d.cents)} on ${formatDate(d.date)}`, Icon: FileText, sep: !i }))];
  return (
    <>
      <NewButton items={items} menuLabel="New Journal Entry" onPick={(k) => setFresh(k === 'new' ? { journal } : k.startsWith('t:') ? { templateId: k.slice(2) } : { draftId: k })} style={{ fontSize: 13, height: 30, padding: '0 12px' }} />
      {fresh && <EntryEditorSheet fresh={fresh} backTo={backTo} onClose={() => setFresh(null)} onLeft={read} onPosted={onPosted} />}
    </>
  );
}
