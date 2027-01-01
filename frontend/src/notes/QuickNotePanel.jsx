// Quick Note (Oct 29 2026): the slide-over that opens from the + menu's New Note (or
// Ctrl+Alt+N / Ctrl+Cmd+N) on any screen. It writes today's scratchpad - the
// one 'daily' note per day, made on the first word - or the note last opened
// on the Notes page, and links to the full page. Saving is the Notes page's
// own (useNoteSync), so both always show the same words. Make a Task works
// here as on the Notes page; what it made is said in the foot (Oct 31 2026).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ArrowUpRight, Check, Loader2, CloudOff } from 'lucide-react';
import BoardIcon from '../components/icons/BoardIcon';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { formatDate } from '../lib/datetime';
import { useDialogFocus } from '../lib/useDialogFocus';
import { useBackToClose } from '../lib/useBackToClose';
import { useScrollLock } from '../lib/useScrollLock';
import { useIsMobile } from '../lib/useIsMobile';
import { useEscapeLayer, usePeople, useTouchUi } from '../tasks/components';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import NoteEditor from './NoteEditor';
import { useNoteSync } from './useNoteSync';
import { createTaskFrom, openTask } from './notesTasks';
import { EDITED } from './noteMedia';
import { localDay, lastNoteId, noteTitle, writeDraft, clearDraft, editedLabel, quickNoteKeys } from './notesModel';
import { newBoardFromAnywhere } from './newBoard';
import './notes.css';

function openInNotes(id) {
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'dashboard', sub: id ? `notes:${id}` : 'notes' } }));
}

function Status({ status, note }) {
  if (status === 'saving') return <><Loader2 size={12} className="spin" aria-hidden="true" /> Saving…</>;
  if (status === 'dirty') return <>Unsaved changes</>;
  if (status === 'error') return <><CloudOff size={12} aria-hidden="true" /> Not saved yet - kept on this device</>;
  if (status === 'conflict') return <>Changed somewhere else - open it in Notes to choose</>;
  if (!note) return null;
  return <><Check size={12} aria-hidden="true" /> Saved{note.updatedAt ? ` · ${editedLabel(note.updatedAt)}` : ''}</>;
}

// Today has no scratchpad yet: the first words (or a voice note or video)
// make it. The SAME editor then stays on as that note's editor (Neil,
// 11/10/2026): it used to hand over to a fresh SyncedNote, and the letters
// typed while that one started up were lost - "Walked the north side of the
// building" was kept as "...of the bu". While the new note loads, what is
// typed goes into its local draft, which useNoteSync reads and saves when it
// arrives; after that, edits go through useNoteSync like any note.
export const hasContent = (html) => /<(audio|video|img)\b/i.test(html) || !!html.replace(/<[^>]+>/g, '').trim();

function FirstWrite({ day, people, onMade, onNote, onMakeTask, onEditor }) {
  const latest = useRef('');
  const making = useRef(false);
  const made = useRef(null);     // { id, rev, title } once the note exists
  const [madeId, setMadeId] = useState(null);
  const sync = useNoteSync(madeId);
  const loaded = !!madeId && sync.status !== 'loading' && !!sync.note;
  const [error, setError] = useState('');
  useEffect(() => { if (madeId) onNote({ note: sync.note, status: sync.status }); }, [madeId, sync.note, sync.status, onNote]);
  // Closed before the new note took over here (it was still being made, or
  // still loading): what was typed after the first keystroke is only in the
  // local draft, and the Notes list kept the first letter. Send it then; the
  // draft stays on the device if that fails, and comes back on the next open.
  const madeWith = useRef('');   // the body the note was created with
  const loadedRef = useRef(false);
  useEffect(() => { loadedRef.current = loaded; }, [loaded]);
  const gone = useRef(false);
  const sendLate = () => {
    const m = made.current;
    if (!m || loadedRef.current || latest.current === madeWith.current) return;
    api.noteUpdate(m.id, { rev: m.rev, body: latest.current }).then(() => clearDraft(m.id)).catch(() => {});
  };
  useEffect(() => { gone.current = false; return () => { gone.current = true; sendLate(); }; }, []);
  const onChange = async (html) => {
    latest.current = html;
    if (loaded) { sync.edit({ body: html }); return; }
    if (made.current) { writeDraft(made.current.id, { ...made.current, body: html }); return; }
    if (making.current || !hasContent(html)) return;
    making.current = true;
    try {
      const n = await api.noteCreate({ kind: 'daily', day, body: html });
      made.current = { id: n.id, rev: n.rev, title: n.title };
      madeWith.current = html;
      // Whatever was typed while it was being made is saved when it loads.
      writeDraft(n.id, { ...made.current, body: latest.current });
      if (gone.current) sendLate();   // closed meanwhile: nothing loads it here to save it
      setMadeId(n.id);
      onMade(n.id);
    } catch (e) {
      making.current = false;
      setError(e.message || 'Could not start today\'s scratchpad');
    }
  };
  return (<>
    {error && <ErrorBanner message={error} />}
    {/* `value` stays '' until the note has loaded; then it is the note's body,
        which is what this editor already shows, so nothing is replaced. */}
    <NoteEditor value={loaded ? sync.note.body || '' : ''} onChange={onChange} people={people} compact autoFocus onEditor={onEditor}
      onMakeTask={loaded ? (line) => onMakeTask(line, sync.note) : undefined}
      placeholder="Today's scratchpad. Type / for blocks, [ ] for a checklist." />
  </>);
}

function SyncedNote({ id, people, onNote, onMakeTask, onEditor }) {
  const sync = useNoteSync(id);
  const { note, status } = sync;
  useEffect(() => { onNote({ note, status }); }, [note, status, onNote]);
  if (status === 'loading') return <div style={{ paddingTop: 14 }}><SkeletonBlocks count={3} height={56} /></div>;
  if (!note) return <div className="nt-empty"><strong>This note is not available</strong>It may have been deleted, or it is no longer shared with you.</div>;
  const readOnly = !!note.trashedAt || note.can === 'read';
  return (<>
    {note.kind !== 'daily' && (
      <input className="nt-title" style={{ fontSize: 18, marginTop: 12 }} value={note.title || ''} readOnly={readOnly}
        placeholder="Untitled Note" aria-label="Note title" onChange={(e) => sync.edit({ title: e.target.value })} />
    )}
    <NoteEditor value={note.body || ''} readOnly={readOnly} people={people} compact autoFocus onEditor={readOnly ? undefined : onEditor}
      onChange={(html) => sync.edit({ body: html })} onMakeTask={readOnly ? undefined : (line) => onMakeTask(line, note)}
      placeholder="Today's scratchpad. Type / for blocks, [ ] for a checklist." />
  </>);
}

// `seed` (HTML): words handed over with the open (Share to Nexus,
// lib/shareTarget.js) - written at the end of today's note, once, as if typed.
export default function QuickNotePanel({ onClose, seed = '' }) {
  const day = localDay();
  const people = usePeople();
  const panelRef = useRef(null);
  const last = lastNoteId();
  const [dailyId, setDailyId] = useState(null);   // null = loading, '' = none yet
  const [madeHere, setMadeHere] = useState('');   // today's note, made by FirstWrite - which keeps editing it
  const [error, setError] = useState('');
  const [mode, setMode] = useState('today');
  const [shown, setShown] = useState({ note: null, status: 'loading' });
  const [said, setSaid] = useState(null);    // { text, taskId } after Make a Task
  const saidTimer = useRef(null);
  const { myEmail } = useRole() || {};
  // New Board (Neil, 11/02/2026): Notes opens with the template question,
  // the same one its own New Board asks.
  const newBoard = () => { newBoardFromAnywhere(); onClose(); };
  useEscapeLayer(onClose);
  // A phone: Back closes the note, not the screen under it, which stays where
  // it was scrolled - as a note opened on the Notes page (NotesPage PhoneSheet).
  useBackToClose(useTouchUi(), onClose);
  useScrollLock(useIsMobile());
  useEffect(() => () => clearTimeout(saidTimer.current), []);
  const say = (text, taskId) => {
    clearTimeout(saidTimer.current);
    setSaid({ text, taskId });
    saidTimer.current = setTimeout(() => setSaid(null), 6000);
  };
  const makeTask = async (line, note) => {
    if (!line) { say('Put the cursor on a line (or select text) to make it a task'); return; }
    try {
      const t = await createTaskFrom(line, note, myEmail);
      say(`Task created: ${line.slice(0, 60)}`, t?.id);
      return t;   // the editor turns the line into a link to it (NoteEditor makeTask)
    } catch (e) { say(e.message || 'Could not create the task'); return null; }
  };
  useDialogFocus(panelRef);
  // The editor arrives through NoteEditor's onEditor; the words go in on the
  // next pass, after the editor has settled on the note's own text (written
  // any sooner, its load would replace them).
  const [seedEditor, setSeedEditor] = useState(null);
  const seedLeft = useRef(seed);
  useEffect(() => {
    if (!seedEditor || seedEditor.isDestroyed || !seedEditor.isEditable || !seedLeft.current) return;
    const html = seedLeft.current;
    seedLeft.current = '';
    seedEditor.chain().focus('end').setMeta(EDITED, true).insertContent(html).run();
  }, [seedEditor]);
  const onSeedEditor = seed ? setSeedEditor : undefined;

  useEffect(() => {
    let alive = true;
    api.noteDaily(day).then((r) => { if (alive) setDailyId(r?.note?.id || ''); })
      .catch((e) => { if (alive) { setError(e.message || 'Could not open Quick Note'); setDailyId(''); } });
    return () => { alive = false; };
  }, [day]);

  const showLast = !!last && last !== dailyId;
  const id = mode === 'last' && showLast ? last : dailyId;

  return createPortal(
    <>
      <div className="nt-qn-overlay" onClick={onClose} aria-hidden="true" />
      <aside ref={panelRef} className="nt-qn" data-nx-noguard="" role="dialog" aria-modal="true" aria-label="Quick Note">
        <div className="nt-qn-head">
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div className="nt-qn-title">Quick Note</div>
            <div className="nt-qn-sub">
              {mode === 'today' || !showLast ? `Today's Scratchpad · ${formatDate(day)}` : noteTitle(shown.note)}
            </div>
          </div>
          <button type="button" className="nt-text-btn" onClick={newBoard} title="A whiteboard to draw, plan and mark things up">
            <BoardIcon size={14} aria-hidden="true" /> New Board
          </button>
          <button type="button" className="nt-text-btn" onClick={() => { openInNotes(id || ''); onClose(); }}>
            Open in Notes <ArrowUpRight size={14} aria-hidden="true" />
          </button>
          <button type="button" className="nt-icon-btn" aria-label="Close Quick Note" onClick={onClose}><X size={18} /></button>
        </div>
        {showLast && (
          <div className="nt-qn-switch" role="tablist" aria-label="Which note">
            <button type="button" role="tab" aria-selected={mode === 'today'} className={`nt-view${mode === 'today' ? ' is-on' : ''}`} onClick={() => setMode('today')}>Today</button>
            <button type="button" role="tab" aria-selected={mode === 'last'} className={`nt-view${mode === 'last' ? ' is-on' : ''}`} onClick={() => { setMode('last'); setMadeHere(''); }}>Last Opened</button>
          </div>
        )}
        <div className="nt-qn-body">
          {error && <div style={{ paddingTop: 12 }}><ErrorBanner message={error} /></div>}
          {dailyId === null && mode === 'today' && <div style={{ paddingTop: 14 }}><SkeletonBlocks count={3} height={56} /></div>}
          {(dailyId === '' || (madeHere && dailyId === madeHere)) && mode === 'today' && !error && (
            <FirstWrite day={day} people={people} onNote={setShown} onMakeTask={makeTask} onEditor={onSeedEditor}
              onMade={(madeId) => { setMadeHere(madeId); setDailyId(madeId); }} />
          )}
          {id && !(mode === 'today' && id === madeHere) && <SyncedNote key={id} id={id} people={people} onNote={setShown} onMakeTask={makeTask} onEditor={onSeedEditor} />}
        </div>
        <div className="nt-qn-foot" aria-live="polite">
          {said ? (
            <span className="nt-qn-said">
              {said.text}
              {said.taskId && (
                <button type="button" className="nt-text-btn" onClick={() => { openTask(said.taskId); onClose(); }}>Open Task</button>
              )}
            </span>
          ) : id ? <Status status={shown.status} note={shown.note} /> : <span>Saves as you type</span>}
          {!said && <span className="nt-qn-keys">{quickNoteKeys()} opens this anywhere</span>}
        </div>
      </aside>
    </>,
    document.body,
  );
}
