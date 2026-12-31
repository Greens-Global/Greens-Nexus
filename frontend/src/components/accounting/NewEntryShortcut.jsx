// New Journal Entry from the top bar (Neil, 12/30/2026: "make a shortcut on the
// top navigation bar to the journal entry option because it will get used quite
// often"). One way to start, asked for in three places: the button here, in
// Accounting; the bolt's first icon; and C then J (lib/quickCreate.js). It opens
// over the screen the person is on. Drawn only for the people who may write to
// Intacct (useRole's canPostEntries); the server asks again when it opens and at
// every step after (accounting_entry_edit._must_push). The editor is loaded when
// it is first wanted, so the top bar stays light (NewEntryFlow.jsx).
import { Component, Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookPlus, Plus } from 'lucide-react';
import { ENTRY_PHONE, NEW_ENTRY_EVENT } from '../../lib/quickCreate';
import { useIsMobile } from '../../lib/useIsMobile';
import { dialog } from '../../ui/dialog';
import { ModalLoading } from '../AsyncState';

const NewEntryFlow = lazy(() => import('./NewEntryFlow'));

// Its code failing to load (a deploy swapped it) closes it with a word, never the top bar with it.
class Guard extends Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? null : this.props.children; }
}

export default function NewEntryShortcut({ inBar = false, tight = false }) {
  const phone = useIsMobile(ENTRY_PHONE);
  const [on, setOn] = useState(false);
  const start = useCallback(() => setOn(true), []);
  useEffect(() => {
    if (phone) return undefined;
    window.addEventListener(NEW_ENTRY_EVENT, start);
    return () => window.removeEventListener(NEW_ENTRY_EVENT, start);
  }, [phone, start]);
  if (phone && !on) return null;
  return (
    <>
      {inBar && !phone && (
        <button type="button" className={`icon-btn je-short${tight ? ' is-tight' : ''}`} onClick={start} aria-label="New Journal Entry" title="New Journal Entry (C then J)">
          <Plus size={16} className="je-plus" aria-hidden="true" /><BookPlus size={18} className="je-book" aria-hidden="true" /><span>Journal Entry</span>
        </button>
      )}
      {on && (
        <Guard onFail={() => { setOn(false); dialog.alert('Nexus may have just been updated. Reload the page and try again.', { title: 'The Entry Could Not Be Opened' }); }}>
          <Suspense fallback={createPortal(<ModalLoading />, document.body)}><NewEntryFlow onDone={() => setOn(false)} /></Suspense>
        </Guard>
      )}
    </>
  );
}
