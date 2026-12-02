// A Sheet opened from Documents (Neil, 11/05/2026, routers/documents.py
// "Working together"). The workbook engine is frontend/src/sheets (loaded with
// this page); this file is the frame around it: the title, Share, who is here,
// the save state, and the live session (docLive/useLiveSession.js). An editor
// always works in the live session - alone it is just the save path; a viewer
// sees the saved copy and follows saves (GET /head every 10 s).
import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Users, Braces, History, MoreVertical } from 'lucide-react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { usePeople } from '../tasks/components';
import { useIsMobile } from '../lib/useIsMobile';
import { SkeletonBlocks, ErrorBanner } from '../components/AsyncState';
import FullScreenButton, { useFullScreen } from '../components/FullScreenButton';
import { SheetEditor, seedSheetDoc, snapshotOf, validateSheetDoc } from '../sheets';
import { useLiveSession, useHeadPoll } from './useLiveSession';
import ShareDocumentDialog, { LivePeople } from './ShareDocumentDialog';
import SheetVariablesDialog, { useSheetVariables } from './SheetVariables';
import SheetHistoryDialog from './SheetHistory';
import { caretColor } from '../notes/useNoteCollab';
import { reportError } from '../lib/errorReporter';
import { dialog } from '../ui/dialog';
import { isUntitled, askForName, UNTITLED_SHEET } from '../lib/untitled';
import { sendPdfToSign } from './sheetOut';
import './docLive.css';

const SAVE_MS = 1200;

// The engine crashed drawing this sheet (a state no check foresaw): never a
// blank page - offer the saved copy and Version History instead.
class SheetBoundary extends Component {
  constructor(props) { super(props); this.state = { crashed: false }; }
  static getDerivedStateFromError() { return { crashed: true }; }
  componentDidCatch(error) { reportError(`Sheets grid crashed: ${error?.message || error}`, error?.stack || ''); }
  render() {
    if (!this.state.crashed) return this.props.children;
    return (
      <div role="alert" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
        <ErrorBanner message="This sheet could not be shown. Reload it from the last saved copy, or restore an earlier one from Version History." />
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="primary-btn" onClick={async () => { await this.props.onReload?.(); this.setState({ crashed: false }); }}>Reload From the Saved Copy</button>
          <button type="button" className="secondary-btn" onClick={this.props.onHistory}>Version History</button>
        </div>
      </div>
    );
  }
}
const SAVE_WORD = { saving: 'Saving...', saved: 'Saved', error: 'Not Saved - Retrying' };

export default function SheetWorkspace({ docId, onClose, toastOk, toastErr, employees = [], entities = [] }) {
  const { myEmail } = useRole();
  const people = usePeople();
  const me = (myEmail || '').toLowerCase();
  const myName = people.find((p) => p.email === me)?.name || me;
  const [row, setRow] = useState(null);
  const [error, setError] = useState('');
  const [title, setTitle] = useState('');
  const [saveState, setSaveState] = useState('');
  const [shareOpen, setShareOpen] = useState(false);
  const [varsOpen, setVarsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // On a phone (Neil, 12/01/2026) the sheet is ONE header row - Back, the name,
  // the save state, Share and the Menu - then the grid and the bar on the
  // keyboard (sheets/PhoneBar.jsx). Variables and Version History move into
  // the Menu; Full Screen is a computer's.
  const isPhone = useIsMobile();
  const [menuOpen, setMenuOpen] = useState(false);
  const vars = useSheetVariables(docId);
  const [full, toggleFull] = useFullScreen('documents-sheet');

  const load = useCallback(() => api.getDocument(docId)
    // An unnamed sheet shows an empty name box saying "Untitled Sheet" (lib/untitled.js).
    .then((r) => { setRow(r); setTitle(isUntitled(r.title) ? '' : r.title || ''); setError(''); })
    .catch((e) => setError(e?.message || 'Could not open this sheet.')), [docId]);
  useEffect(() => { load(); }, [load]);

  const canEdit = !!row && row.access !== 'view' && row.status === 'draft';
  const live = useLiveSession({ docId, enabled: canEdit, me, name: myName, seed: seedSheetDoc, validate: validateSheetDoc });

  // A viewer (or an editor whose live session could not start) reads the saved copy.
  // `unreadable` = the saved copy itself cannot be shown: say so, never a skeleton forever.
  const read = useMemo(() => {
    if (!row || (canEdit && live.status !== 'failed')) return { doc: null, unreadable: false };
    try { const d = seedSheetDoc(row.content); validateSheetDoc(d); return { doc: d, unreadable: false }; } catch { return { doc: null, unreadable: true }; }
  }, [row, canEdit, live.status]);
  const readDoc = read.doc;
  const moved = useHeadPoll(docId, row?.currentVersion, !!row && !canEdit);
  useEffect(() => { if (moved) load(); }, [moved, load]);

  // Autosave: a local change waits SAVE_MS for the next one; a failure retries.
  const timer = useRef(0);
  const pending = useRef(false);
  const saving = useRef(null);
  const flushRef = useRef(null);
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    if (!pending.current) return saving.current;
    pending.current = false;
    setSaveState('saving');
    saving.current = live.save(snapshotOf)
      .then(() => setSaveState('saved'))
      .catch((e) => {
        if (e?.status === 403) { setSaveState(''); toastErr?.('You can only view this sheet now.'); load(); return; }
        if (e?.status === 413) { setSaveState('error'); pending.current = true; toastErr?.(e.message); return; }
        setSaveState('error');
        pending.current = true;
        timer.current = setTimeout(() => flushRef.current?.(), 5000);
      });
    return saving.current;
  }, [live, toastErr, load]);
  useEffect(() => { flushRef.current = flush; }, [flush]);
  const liveSaveRef = useRef(live.save);
  useEffect(() => { liveSaveRef.current = live.save; }, [live.save]);
  useEffect(() => { live.setFlush(flush); }, [live, flush]);
  const onChange = useCallback(() => {
    pending.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => flush(), SAVE_MS);
  }, [flush]);
  useEffect(() => {
    const warn = (e) => { if (pending.current) { e.preventDefault(); e.returnValue = ''; } };
    // The tab hidden or the page going away: save now rather than in a moment.
    // An ordinary request - the save is too large for a keepalive one (64 KB).
    const onHide = () => { if (document.visibilityState === 'hidden' && pending.current) flushRef.current?.(); };
    const onPageHide = () => { if (pending.current) flushRef.current?.(); };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      clearTimeout(timer.current);
      // Leaving within SAVE_MS of the last change another way than Back
      // (another Files tab, a sidebar module, a bell row) used to drop the
      // pending save with its timer. The save the timer would have fired
      // goes out instead - the session's document outlives this page - and
      // no state is set here. (Back has already saved: nothing pending.)
      if (pending.current) {
        pending.current = false;
        try { liveSaveRef.current(snapshotOf)?.catch(() => {}); } catch { /* leaving must never fail on a save */ }
      }
    };
  }, []);
  // The live state broke the grid: drop it on the server (editors) so every
  // session rebuilds from the saved content, then reopen.
  const reloadFromSaved = async () => {
    if (canEdit) { try { await api.documentCollabReset(docId); } catch { /* the reload still rereads */ } live.restart(); }
    await load();
  };
  // Still unnamed (Neil, 11/10/2026): an editor names it before leaving;
  // Keep Editing stays on the sheet.
  const close = async () => {
    if (canEdit && isUntitled(title.trim() || row?.title)) {
      const name = await askForName(dialog, { kind: 'sheet' });
      if (!name) return;
      try { const out = await api.updateDocument(docId, { title: name }); setRow((r) => ({ ...r, title: out.title })); setTitle(out.title); }
      catch (e) { toastErr?.(e?.message || 'Could not rename the sheet.'); return; }
    }
    try { await flush(); } catch { /* the toast said so */ }
    onClose?.();
  };

  // File > Send For Signature: what was typed is saved first, then the PDF
  // goes to the Send wizard. The sheet itself stays a draft (sheetOut.js).
  const sendForSignature = async (pdf) => {
    try { await flush(); } catch { /* the toast said so */ }
    sendPdfToSign(pdf);
  };

  const saveTitle = async () => {
    const t = title.trim();
    const shown = isUntitled(row?.title) ? '' : row?.title || '';
    if (!t || !row || t === row.title) { setTitle(t && row && t === row.title ? t : shown); return; }
    try { const out = await api.updateDocument(docId, { title: t }); setRow((r) => ({ ...r, title: out.title })); }
    catch (e) { toastErr?.(e?.message || 'Could not rename the sheet.'); setTitle(isUntitled(row.title) ? '' : row.title); }
  };

  if (error) return <div style={{ padding: 20 }}><ErrorBanner message={error} /><button type="button" className="secondary-btn" onClick={onClose} style={{ marginTop: 12 }}>Back</button></div>;
  if (!row) return <SkeletonBlocks count={8} height={36} />;

  const doc = canEdit && live.status !== 'failed' ? live.doc : readDoc;
  const closeMenu = () => setMenuOpen(false);
  const phoneExtra = [{ label: 'Sheet', items: [
    { label: 'Variables', icon: Braces, onClick: () => setVarsOpen(true) },
    { label: 'Version History', icon: History, onClick: () => setHistoryOpen(true) },
  ] }];
  const word = !canEdit ? (row.access === 'view' ? 'View Only' : 'Read Only') : SAVE_WORD[saveState] || '';

  return (
    <div className={`dl-sheet-page${isPhone ? ' is-phone' : ''}`}>
      <div className="dl-sheet-head">
        <button type="button" className="dl-icon-btn" aria-label="Back to Documents" title="Back to Documents" onClick={close}><ArrowLeft size={18} /></button>
        <input className="dl-sheet-title" value={title} disabled={!canEdit} aria-label="Sheet name" maxLength={200} placeholder={UNTITLED_SHEET}
          onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setTitle(isUntitled(row.title) ? '' : row.title); e.currentTarget.blur(); } }} />
        <span className="dl-sheet-save" aria-live="polite">{word}</span>
        {canEdit && <LivePeople peers={live.peers} status={live.status} />}
        {isPhone ? (
          <>
            <button type="button" className="dl-icon-btn" aria-label="Share" title="Share" onClick={() => setShareOpen(true)}><Users size={19} /></button>
            <button type="button" className="dl-icon-btn" aria-label="Sheet Menu" title="Sheet Menu" aria-haspopup="menu" onClick={() => setMenuOpen(true)}><MoreVertical size={19} /></button>
          </>
        ) : (
          <>
            <button type="button" className="secondary-btn" onClick={() => setVarsOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Braces size={14} /> Variables
            </button>
            <button type="button" className="secondary-btn" onClick={() => setShareOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Users size={14} /> Share
            </button>
            <button type="button" className="dl-icon-btn" aria-label="Version History" title="Version History" onClick={() => setHistoryOpen(true)}><History size={17} /></button>
            <FullScreenButton on={full} onToggle={toggleFull} className="dl-icon-btn" />
          </>
        )}
      </div>
      {canEdit && live.status === 'failed' && (
        <div className="dl-sheet-note" role="status">
          Live editing could not start, so this is the saved copy, read only.
          <button type="button" className="secondary-btn" onClick={live.restart}>Try Again</button>
        </div>
      )}
      <div className="dl-sheet-body">
        {doc
          ? <SheetBoundary key={doc.guid} onHistory={() => setHistoryOpen(true)} onReload={reloadFromSaved}><SheetEditor key={doc.guid} doc={doc} awareness={canEdit ? live.awareness : null} canEdit={canEdit && !!live.doc}
              me={{ email: me, name: myName, color: caretColor(me) }} title={row.title} onChange={onChange} toastErr={toastErr}
              variables={vars.variables} variableValues={vars.values} onSendForSignature={sendForSignature}
              phone={isPhone} phoneMenuOpen={menuOpen} onPhoneMenuClose={closeMenu} phoneMenuExtra={phoneExtra} /></SheetBoundary>
          : read.unreadable
            ? (
              <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
                <ErrorBanner message="This copy of the sheet could not be opened. Restore an earlier copy from Version History." />
                <button type="button" className="secondary-btn" onClick={() => setHistoryOpen(true)}>Version History</button>
              </div>
            )
            : <div style={{ padding: 16 }}><SkeletonBlocks count={10} height={28} /></div>}
      </div>
      {historyOpen && (
        <SheetHistoryDialog docId={docId} canRestore={row.access !== 'view'} onClose={() => setHistoryOpen(false)}
          nameOf={(email) => people.find((p) => p.email === (email || '').toLowerCase())?.name}
          onRestored={(v) => { setHistoryOpen(false); toastOk?.(`Restored version ${v.versionNo}`); live.restart(); load(); }} />
      )}
      {varsOpen && (
        <SheetVariablesDialog docId={docId} canManage={row.access === 'owner'} subject={vars.subject} employees={employees} entities={entities}
          variables={vars.variables} values={vars.values} onClose={() => setVarsOpen(false)} onChanged={vars.reload} />
      )}
      {shareOpen && (
        <ShareDocumentDialog doc={row} canManage={row.access === 'owner'} onClose={() => setShareOpen(false)}
          onChanged={(out) => { if (out) setRow((r) => ({ ...r, sharedWith: out.sharedWith || [] })); toastOk?.('Sharing updated'); }} />
      )}
    </div>
  );
}
