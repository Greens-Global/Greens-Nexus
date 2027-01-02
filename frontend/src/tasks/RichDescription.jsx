// Task Module - rich description editor. TipTap document with an Asana-style
// toolbar, shared by the Create-a-Task modal and the task detail drawer.
//
// The value is HTML. Old plain-text descriptions still render (TipTap wraps
// them in a paragraph), so no migration.
//
// Voice (Neil, Oct 30 2026): a Dictate mic in the toolbar types what is said
// at the cursor (lib/voice.js - the browser's own speech service, no AI), and
// a composer that stages files (onStageFiles: task comments) also records a
// voice note, staged with its other files. Nothing audio goes INTO the HTML -
// a voice note is an attachment. Outbound sync sends this HTML to
// Asana's html_notes - see backend/asana_sync.py.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Image from '@tiptap/extension-image';
import { Mark, mergeAttributes } from '@tiptap/core';
import { Selection } from '@tiptap/pm/state';
import {
  Plus, Undo2, Redo2, Bold, Italic, Underline as UnderlineIcon, Highlighter,
  Strikethrough, List, ListOrdered, IndentIncrease, Link2, Code, SquareCode,
  Sparkles, Check, X, Loader2, Paperclip, ImagePlus, Mic, AudioLines, Square,
} from 'lucide-react';
import { NX, FONT } from './theme';
import { Avatar, useImageZoom, useTouchUi } from './components';
import { useVisualViewport } from '../lib/useVisualViewport';
import { caretMenuPos } from './caretMenu';
import AnchoredMenu from '../components/AnchoredMenu';
import { api } from '../api';
import { useTaskAi } from './aiStatus';
import { matchPeople } from '../lib/peopleSearch';
import { RecordLink, useRecordSearch, recordContent, RECORD_META } from '../notes/recordLink';
import { canDictate, useDictation, canRecord, useVoiceRecorder, clock, spokenAfter, useReportRecording, STOP_VOICE_FIRST } from '../lib/voice';

// Highlight, as a local mark. @tiptap/extension-highlight would be a new
// dependency for one mark; StarterKit already ships everything else the toolbar
// needs (underline, link, code, code block, lists, strike, history).
const Highlight = Mark.create({
  name: 'highlight',
  parseHTML: () => [{ tag: 'mark' }],
  renderHTML: ({ HTMLAttributes }) => ['mark', mergeAttributes(HTMLAttributes), 0],
  addCommands() {
    return { toggleHighlight: () => ({ commands }) => commands.toggleMark(this.name) };
  },
});

// An empty TipTap document serializes as "<p></p>", not "" - callers comparing
// against '' would otherwise see every untouched description as dirty.
export const isEmptyDoc = (html) => !String(html || '').replace(/<p>\s*<\/p>/g, '').replace(/<[^>]*>/g, '').trim();

// Built per editor rather than shared, so each one can carry its own
// placeholder - a description says "Add more detail…", a ticket's internal note
// has to say it is a note (Sagar, Sept 2 2026). Everything else is identical.
const buildExtensions = (placeholder) => [
  StarterKit.configure({
    link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' } },
  }),
  Highlight,
  // allowBase64: a pasted/inserted image with no task to upload to yet (the
  // Create Task form, a ticket reply) is stored inline as a data: URL. The
  // extension's default parse rule SKIPS data: images, so they showed while
  // typing, saved fine, and then vanished from the editor on the next load.
  Image.configure({ inline: false, allowBase64: true, HTMLAttributes: { style: 'max-width:100%;height:auto;border-radius:8px' } }),
  Placeholder.configure({ placeholder }),
  // Record links (Neil, 11/07/2026): a [[ chip always renders; typing [[
  // offers the picker only where the editor says `recordLinks`.
  RecordLink,
];

function Btn({ icon: Icon, label, active, disabled, onClick, danger, big = false }) {
  return (
    <button type="button" title={label} aria-label={label} disabled={disabled}
      // Out of the Tab order: the toolbar's ~16 buttons were each a Tab stop,
      // so tabbing from the Description to Project in Create a Task took
      // sixteen presses (Oct 13 2026). They act on the text selection, so they
      // are pointer tools; from the keyboard the editor's own shortcuts do the
      // same (Ctrl+B / I / U, Ctrl+Shift+8 / 7 for lists, Ctrl+Z / Y).
      tabIndex={-1}
      // onMouseDown-preventDefault keeps the selection alive: a plain onClick
      // blurs the editor first, so the command would apply to nothing.
      onMouseDown={(e) => { e.preventDefault(); if (!disabled) onClick(); }}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: big ? 36 : 28, height: big ? 36 : 28, borderRadius: big ? 18 : 6, border: 'none', flexShrink: 0,
        background: active ? (danger ? NX.red : NX.border2) : 'transparent',
        color: disabled ? NX.faint : (active ? (danger ? '#fff' : NX.ink) : NX.dim),
        cursor: disabled ? 'default' : 'pointer',
      }}>
      <Icon size={15} />
    </button>
  );
}

const Divider = () => <span style={{ width: 1, height: 18, background: NX.border, flexShrink: 0, margin: '0 2px' }} />;

export default function RichDescription({
  value, onChange, onCommit, autoFocus = false, minHeight = 120,
  // Task attachments. Given a File, the parent stores it and returns
  // { url, name } (or null). Undefined = the "+" menu only offers inline images.
  onAttachFile,
  // Comment composers: a paperclip in the toolbar that hands the picked files
  // back to the parent to stage (posted with the comment, not embedded). A
  // pasted or inserted picture is staged too: a file, never raw image data in
  // the words.
  onStageFiles,
  // People available to @mention. Undefined disables mentions entirely.
  mentionPeople,
  // Ctrl/Cmd+Enter submit (comment composer).
  onSubmit,
  // (recording) - a voice note is recording here; the composer's Post /
  // Save waits for Stop (VoiceNoteButton's STOP_VOICE_FIRST).
  onRecordingChange,
  placeholder = 'Add more detail…',
  toolbar = true,
  // A one-line composer pinned to the bottom of a phone screen (the ticket
  // card's reply box, 11/03/2026): no toolbar, the Dictate mic inside the box
  // on the right, the text scrolls past `compact` px and the @mention list
  // opens upward - there is no room under a box at the screen's foot.
  compact = 0,
  // Record links (Neil, 11/07/2026, notes/recordLink.jsx): [[ opens a picker
  // of notes, tasks, tickets, jobs and pages; the pick is a chip that opens
  // the record, and the record lists this place under Mentioned In. Only
  // where the words stay inside the company - a task's description and
  // comments, a ticket's internal note - never a reply mailed to a requester.
  recordLinks = false,
  // `short` (11/15/2026, the phone's New Task form): one row - Dictate, Bold,
  // Italic, the two lists and Link. The full row wrapped to two lines of
  // sixteen buttons on a phone.
  short = false,
  // The ticket screen's reply box (12/05/2026) draws its own frame and its
  // own bottom row, so the editor can step back: `bare` drops this frame,
  // `dictateButton={false}` leaves the mic out of the toolbar, and
  // `handleRef` is filled with { focus(), toggleDictation() } so the box's
  // own mic and its R / N / E keys reach the editor. `onDictationChange(bool)`
  // says when the mic is listening. All off by default - nothing else changes.
  bare = false,
  dictateButton = true,
  handleRef = null,
  onDictationChange = null,
  // The last commit did not save: leaving the box commits again, though
  // nothing was typed since.
  unsaved = false,
  // Stepping away while a voice note records keeps it: it is staged through
  // onStageFiles as if Stop had been pressed (a task's comment boxes).
  keepVoiceOnLeave = false,
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [ai, setAi] = useState(null);   // { busy, error, suggestion, original }
  const aiOn = useTaskAi();
  // @mention autocomplete: { query, index, coords } while an @word is being typed.
  const [mention, setMention] = useState(null);
  // [[ record picker: { query, from, index } while a [[word is being typed.
  const [rec, setRec] = useState(null);
  const addRef = useRef(null);
  const fileRef = useRef(null);
  const imageRef = useRef(null);
  const stageRef = useRef(null);
  // Double-click, not click: a single click on an image in the editor selects
  // it (to delete or move it), which must keep working.
  const [zoomImage, zoomViewer] = useImageZoom();
  // handlePaste is captured once when the editor is created, so it can't close
  // over `attach` directly - that would freeze the first render's callback.
  const pasteRef = useRef(() => {});
  // Same reason as pasteRef: editorProps/onUpdate are captured once at creation.
  const mentionScanRef = useRef(() => {});
  const mentionKeyRef = useRef(() => false);
  const submitRef = useRef(null);
  // Dictation types into the editor; a voice note is staged like a picked file.
  const editorRef = useRef(null);
  const dictation = useDictation((said) => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return;
    const at = ed.state.selection.to;
    const $at = ed.state.doc.resolve(at);
    const text = spokenAfter($at.parent.textBetween(0, $at.parentOffset, '\n', '\ufffc'), said);
    // No focus(): on a phone that would pop the keyboard up over the words.
    if (text) ed.chain().insertContentAt(at, text).run();
  });
  const voice = useVoiceRecorder((file) => onStageFiles?.([file]), { keepOnLeave: keepVoiceOnLeave });
  useReportRecording(voice.recording, onRecordingChange);
  const recordingRef = useRef(false);
  const [waitForStop, setWaitForStop] = useState(false);
  useEffect(() => { recordingRef.current = voice.recording; }, [voice.recording]);
  const dictateOk = canDictate();
  const voiceOk = !!onStageFiles && canRecord();

  // What the editor held when it was last GIVEN its content (created, or
  // re-synced from `value` below) or last committed. Leaving the box with
  // nothing changed since is not a commit: clicking into and out of an empty
  // description used to hand back '<p></p>' for '', which saved the task,
  // said "Changes saved" and told its people the description had changed.
  const settledRef = useRef(null);
  const unsavedRef = useRef(unsaved);
  useEffect(() => { unsavedRef.current = unsaved; }, [unsaved]);

  const editor = useEditor({
    // eslint-disable-next-line react-hooks/exhaustive-deps
    extensions: useMemo(() => buildExtensions(placeholder), [placeholder]),
    content: value || '',
    autofocus: autoFocus,
    onUpdate: ({ editor: ed }) => { onChange?.(ed.getHTML()); mentionScanRef.current(ed); },
    onBlur: ({ editor: ed }) => {
      const html = ed.getHTML();
      if (html === settledRef.current && !unsavedRef.current) return;
      settledRef.current = html;
      onCommit?.(html);
    },
    editorProps: {
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && submitRef.current) {
          event.preventDefault();
          // Posting now would leave the voice note behind.
          if (recordingRef.current) { setWaitForStop(true); return true; }
          submitRef.current(); return true;
        }
        return mentionKeyRef.current(event);
      },
      // Ctrl+V of a screenshot embeds it (and attaches it to the task when the
      // parent supports that, or stages it where the box stages files) - the module-wide clipboard rule from CLAUDE.md.
      // Returning false for everything else leaves TipTap's normal HTML/text
      // paste handling alone.
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return false;
        event.preventDefault();
        // One after another, so several pasted images keep their order.
        (async () => { for (const f of files) await pasteRef.current(f); })();
        return true;
      },
    },
  });

  // Re-sync when the task changes under us (drawer switching tasks, or a pull
  // landing new content). Guarded on equality so it doesn't stomp typing.
  useEffect(() => {
    // isDestroyed, not just truthiness. TipTap tears the schema down on destroy,
    // so getHTML() on a dead editor throws "Cannot read properties of null
    // (reading 'cached')" - which took out the whole view through
    // ViewErrorBoundary. React's StrictMode remount runs this effect again after
    // the cleanup has already destroyed it, so the window is not hypothetical:
    // it is every mount in development.
    if (!editor || editor.isDestroyed) return;
    const next = value || '';
    const given = next !== editor.getHTML();
    if (given) editor.commands.setContent(next, { emitUpdate: false });
    if (given || settledRef.current === null) settledRef.current = editor.getHTML();
  }, [value, editor]);

  // Inserted AFTER the current selection, never over it. An image that has
  // just been inserted is left selected (a node selection), and setImage /
  // insertContent replace a selection - so picking two pictures used to put the
  // second one in place of the first, leaving only one.
  const insertAfterSelection = useCallback((content) => {
    if (!editor || editor.isDestroyed) return;   // the read/upload outlived the editor
    editor.chain().focus().insertContentAt(editor.state.selection.to, content).run();
  }, [editor]);
  const placeImage = useCallback((src) => insertAfterSelection({ type: 'image', attrs: { src } }), [insertAfterSelection]);

  const insertImage = useCallback(async (file) => {
    const src = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
    if (src) placeImage(src);
  }, [placeImage]);

  const attach = useCallback(async (file) => {
    // Asana parity: the file lands on the task AND, when it's an image, embeds
    // inline where the cursor is.
    const saved = await onAttachFile?.(file).catch(() => null);
    if (!editor || editor.isDestroyed) return;   // the upload outlived the editor
    if (file.type.startsWith('image/')) {
      if (saved?.url) placeImage(saved.url);
      else await insertImage(file);
    } else if (saved?.url) {
      insertAfterSelection(`<a href="${saved.url}">${saved.name || file.name}</a> `);
    }
  }, [editor, insertImage, placeImage, insertAfterSelection, onAttachFile]);

  // A mention is a mailto link, not a custom node: it reuses the Link mark (no extra
  // TipTap package) and degrades to a working mailto anywhere the HTML is rendered
  // plainly, including notification email. The backend scans those hrefs
  // (routers/tasks.py extract_mentions).
  const people = useMemo(() => mentionPeople || [], [mentionPeople]);
  const matches = useMemo(() => {
    if (!mention) return [];
    return matchPeople(people, mention.query, { limit: 6 });
  }, [mention, people]);

  const records = useRecordSearch(rec ? rec.query : null);
  const recRows = records.rows;

  // A touch screen puts the @ and [[ lists beside the caret, above the keyboard
  // (phone review, 01/01/2027); a computer keeps them under the box. Read again
  // as the keyboard slides in and as the page scrolls under the list.
  const touch = useTouchUi();
  const listOpen = touch && ((!!rec && (recRows.length > 0 || records.loading)) || (!!mention && matches.length > 0));
  useVisualViewport(listOpen);
  const [, replace] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    if (!listOpen) return undefined;
    window.addEventListener('scroll', replace, true);
    return () => window.removeEventListener('scroll', replace, true);
  }, [listOpen]);

  const scanForMention = useCallback((ed) => {
    const { state } = ed;
    const { from, empty } = state.selection;
    if (!empty) { setMention(null); setRec(null); return; }
    // Text of the current block up to the cursor.
    const before = state.doc.textBetween(Math.max(0, from - 60), from, '\n', '\ufffc');
    const r = recordLinks ? /\[\[([^[\]\n\ufffc]{0,40})$/.exec(before) : null;
    if (r) {
      setMention(null);
      setRec((prev) => ({ query: r[1], from: from - r[1].length - 2, index: prev ? prev.index : 0 }));
      return;
    }
    setRec(null);
    if (!mentionPeople) return;
    const m = /(^|[\s(])@([\w.\-']*)$/.exec(before);
    if (!m) { setMention(null); return; }
    setMention((prev) => ({ query: m[2], from: from - m[2].length - 1, index: prev ? prev.index : 0 }));
  }, [mentionPeople, recordLinks]);

  useEffect(() => { mentionScanRef.current = scanForMention; }, [scanForMention]);
  useEffect(() => { submitRef.current = onSubmit || null; }, [onSubmit]);
  // Declared before the key handler below, which calls it - a `const` isn't
  // hoisted, so referencing it from an effect defined above throws.
  const insertMention = useCallback((person) => {
    if (!editor || !mention || !person) return;
    editor.chain().focus()
      .deleteRange({ from: mention.from, to: editor.state.selection.from })
      .insertContent([
        { type: 'text', marks: [{ type: 'link', attrs: { href: `mailto:${person.email}` } }],
          text: `@${person.name}` },
        { type: 'text', text: ' ' },
      ])
      // Otherwise the link mark keeps applying to whatever is typed next.
      .unsetMark('link')
      .run();
    setMention(null);
    onChange?.(editor.getHTML());
  }, [editor, mention, onChange]);

  const insertRecord = useCallback((row) => {
    if (!editor || !rec || !row) return;
    editor.chain().focus().deleteRange({ from: rec.from, to: editor.state.selection.from }).insertContent(recordContent(row)).run();
    setRec(null);
    onChange?.(editor.getHTML());
  }, [editor, rec, onChange]);

  useEffect(() => {
    mentionKeyRef.current = (event) => {
      if (rec) {
        if (event.key === 'Escape') { setRec(null); return true; }
        if (!recRows.length) return false;
        if (event.key === 'ArrowDown') { event.preventDefault(); setRec((m) => ({ ...m, index: (m.index + 1) % recRows.length })); return true; }
        if (event.key === 'ArrowUp') { event.preventDefault(); setRec((m) => ({ ...m, index: (m.index - 1 + recRows.length) % recRows.length })); return true; }
        if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); insertRecord(recRows[rec.index] || recRows[0]); return true; }
        return false;
      }
      if (!mention || matches.length === 0) return false;
      if (event.key === 'ArrowDown') { event.preventDefault(); setMention((m) => ({ ...m, index: (m.index + 1) % matches.length })); return true; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setMention((m) => ({ ...m, index: (m.index - 1 + matches.length) % matches.length })); return true; }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); insertMention(matches[mention.index] || matches[0]); return true; }
      if (event.key === 'Escape') { setMention(null); return true; }
      return false;
    };
  }, [mention, matches, insertMention, rec, recRows, insertRecord]);

  // Keep the paste hook pointing at the current `attach`.
  useEffect(() => { pasteRef.current = (f) => (onAttachFile ? attach(f) : onStageFiles ? onStageFiles([f]) : insertImage(f)); }, [attach, insertImage, onAttachFile, onStageFiles]);

  const setLink = useCallback(() => {
    const prev = editor?.getAttributes('link')?.href || '';
    const url = window.prompt('Link URL', prev);
    if (url === null) return;
    if (!url.trim()) { editor?.chain().focus().extendMarkRange('link').unsetLink().run(); return; }
    const href = /^(https?:|mailto:|\/)/i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    editor?.chain().focus().extendMarkRange('link').setLink({ href }).run();
  }, [editor]);

  // Rephrase the plain text, show it beside the original, and only replace the
  // document if the user accepts. Nothing is overwritten optimistically.
  const rephrase = useCallback(async () => {
    if (!editor) return;
    const original = editor.getText().trim();
    if (!original) { setAi({ error: 'Write something first.' }); return; }
    setAi({ busy: true, original });
    try {
      const res = await api.taskAiRephrase({ text: original });
      setAi({ suggestion: res.text, original });
    } catch (e) {
      setAi({ error: e.message || 'Could not rephrase that.' });
    }
  }, [editor]);

  const acceptAi = useCallback(() => {
    const text = ai?.suggestion || '';
    const html = text.split(/\n{2,}/).map((p) =>
      `<p>${p.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/\n/g, '<br>')}</p>`).join('');
    editor?.chain().focus().setContent(html).run();
    onChange?.(editor?.getHTML());
    onCommit?.(editor?.getHTML());
    setAi(null);
  }, [ai, editor, onChange, onCommit]);

  // (useDictation aborts by itself when the editor unmounts.)
  useEffect(() => { editorRef.current = editor; }, [editor]);
  // The caller's handle (see `handleRef` above). Read through refs, so the
  // caller's ref always reaches the live editor and the live dictation.
  const dictationRef = useRef(dictation);
  useEffect(() => { dictationRef.current = dictation; });
  useEffect(() => {
    if (!handleRef) return undefined;
    handleRef.current = {
      focus: () => { const ed = editorRef.current; if (ed && !ed.isDestroyed) ed.chain().focus('end').run(); },
      toggleDictation: () => {
        const ed = editorRef.current; const d = dictationRef.current;
        if (!ed || ed.isDestroyed) return;
        if (d.listening) { d.stop(); return; }
        if (!ed.isFocused) ed.view.dispatch(ed.state.tr.setSelection(Selection.atEnd(ed.state.doc)));
        d.start();
      },
    };
    return () => { handleRef.current = null; };
  }, [handleRef]);
  const listening = dictation.listening;
  useEffect(() => { onDictationChange?.(listening); }, [listening, onDictationChange]);

  const can = useMemo(() => editor?.can().chain().focus(), [editor]);
  if (!editor) return null;

  // The lists' place: under (or over, in a reply box) the box on a computer.
  const byBox = { position: 'absolute', left: 8, zIndex: 70, ...(compact ? { top: -6, transform: 'translateY(-100%)' } : { bottom: -6, transform: 'translateY(100%)' }) };
  const byCaret = (from, width, height) => {
    const at = caretMenuPos(editor, from, width, height);
    return at ? { ...at, position: 'fixed', zIndex: 5200, overflowY: 'auto', fontFamily: FONT } : { ...byBox, width };
  };
  const recAt = !rec ? null : touch ? byCaret(rec.from, 300, Math.max(1, recRows.length) * 32 + 10) : { ...byBox, minWidth: 280, maxWidth: 420 };
  const mentionAt = !mention ? null : touch ? byCaret(mention.from, 260, matches.length * 36 + 10) : { ...byBox, minWidth: 240 };
  const place = (at, list) => (at.position === 'fixed' ? createPortal(list, document.body) : list);

  const wrap = bare ? { fontFamily: FONT } : { border: `1px solid ${NX.border}`, borderRadius: 10, background: NX.surface, fontFamily: FONT };

  return (
    <div style={wrap}>
      <div style={compact ? { display: 'flex', alignItems: 'flex-end' } : undefined}>
      <div className="nx-rich" style={{ padding: compact ? '9px 4px 9px 12px' : '10px 12px', minHeight, cursor: 'text', position: 'relative', ...(compact ? { flex: 1, minWidth: 0 } : null) }}
        onClick={() => editor.chain().focus().run()} onDoubleClick={zoomImage}>
        {compact ? (
          <div className="nx-scroll" style={{ maxHeight: compact, overflowY: 'auto', overscrollBehavior: 'contain' }}><EditorContent editor={editor} /></div>
        ) : <EditorContent editor={editor} />}
        {zoomViewer}
        {recAt && (recRows.length > 0 || records.loading) && place(recAt,
          <div role="listbox" aria-label="Link to a Record" data-no-swipe=""
            style={{ ...recAt, background: NX.surface, border: `1px solid ${NX.border}`,
                     borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4 }}>
            {!recRows.length && <div style={{ padding: '6px 8px', fontSize: 13, color: NX.faint }}>Searching…</div>}
            {recRows.map((row, i) => {
              const meta = RECORD_META[row.kind] || RECORD_META.note;
              const Icon = meta.icon;
              return (
                <div key={row.key} role="option" aria-selected={i === rec.index}
                  onMouseDown={(e) => { e.preventDefault(); insertRecord(row); }}
                  onMouseEnter={() => setRec((m) => ({ ...m, index: i }))}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 13,
                           background: i === rec.index ? NX.hover : 'transparent' }}>
                  <Icon size={14} style={{ color: NX.faint, flexShrink: 0 }} aria-hidden="true" />
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.title}</span>
                  <span style={{ marginLeft: 'auto', fontSize: 12, color: NX.faint, whiteSpace: 'nowrap', flexShrink: 0 }}>{row.detail || meta.label}</span>
                </div>
              );
            })}
          </div>,
        )}
        {mentionAt && matches.length > 0 && place(mentionAt,
          <div data-testid="mention-list" data-no-swipe="" style={{ ...mentionAt, background: NX.surface, border: `1px solid ${NX.border}`,
                        borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4 }}>
            {matches.map((p, i) => (
              <div key={p.email} onMouseDown={(e) => { e.preventDefault(); insertMention(p); }}
                onMouseEnter={() => setMention((m) => ({ ...m, index: i }))}
                style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 6,
                         cursor: 'pointer', fontSize: 13,
                         background: i === mention.index ? NX.hover : 'transparent' }}>
                <Avatar email={p.email} name={p.name} size={22} />
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
              </div>
            ))}
          </div>,
        )}
      </div>
      {compact && dictateOk ? (
        <span style={{ padding: '0 4px 4px 0', flexShrink: 0 }}>
          <Btn icon={Mic} big label={dictation.listening ? 'Stop Dictating' : 'Dictate - type what you say'} active={dictation.listening} danger
            onClick={() => {
              if (dictation.listening) { dictation.stop(); return; }
              if (!editor.isFocused) editor.view.dispatch(editor.state.tr.setSelection(Selection.atEnd(editor.state.doc)));
              dictation.start();
            }} />
        </span>
      ) : null}
      </div>

      {ai?.suggestion && (
        <div style={{ borderTop: `1px solid ${NX.border2}`, padding: '10px 12px', background: NX.hover }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700, color: NX.purpleInk, marginBottom: 6 }}>
            <Sparkles size={13} />Suggested rewrite
          </div>
          <div style={{ fontSize: 13, color: NX.ink, whiteSpace: 'pre-wrap', marginBottom: 8 }}>{ai.suggestion}</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" onClick={acceptAi}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px', borderRadius: 7, border: 'none', background: NX.primary, color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: FONT }}>
              <Check size={13} />Use this
            </button>
            <button type="button" onClick={() => setAi(null)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px', borderRadius: 7, border: `1px solid ${NX.border}`, background: 'transparent', color: NX.dim, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: FONT }}>
              <X size={13} />Discard
            </button>
          </div>
        </div>
      )}
      {ai?.error && (
        <div style={{ borderTop: `1px solid ${NX.border2}`, padding: '7px 12px', fontSize: 12, color: NX.redInk }}>{ai.error}</div>
      )}

      {(dictation.listening || dictation.error) && (
        <div role={dictation.error ? 'alert' : 'status'} style={{ borderTop: `1px solid ${NX.border2}`, padding: '6px 12px', fontSize: 13,
          color: dictation.error ? NX.redInk : NX.dim, display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {!dictation.error && <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: NX.red, flexShrink: 0 }} />}
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {dictation.error || (dictation.interim ? `"${dictation.interim}"` : 'Listening… talk and the words are typed where the cursor is.')}
          </span>
        </div>
      )}
      {(voice.recording || voice.error) && (
        <div role={voice.error ? 'alert' : 'status'} style={{ borderTop: `1px solid ${NX.border2}`, padding: '5px 8px 5px 12px', fontSize: 13,
          color: voice.error ? NX.redInk : NX.ink, display: 'flex', alignItems: 'center', gap: 8 }}>
          {voice.error || (<>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: NX.red, flexShrink: 0 }} />
            <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>Recording a Voice Note {clock(voice.seconds)}</span>
            {waitForStop && voice.recording && <span style={{ color: NX.redInk, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{STOP_VOICE_FIRST}</span>}
            <span style={{ flex: 1 }} />
            <button type="button" onClick={voice.stop}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px', borderRadius: 7, border: 'none', background: NX.red, color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: FONT }}>
              <Square size={11} aria-hidden="true" /> Stop
            </button>
            <button type="button" onClick={voice.cancel} aria-label="Cancel the Voice Note" title="Cancel"
              style={{ display: 'inline-flex', alignItems: 'center', padding: 4, border: 'none', background: 'transparent', color: NX.faint, cursor: 'pointer' }}>
              <X size={14} aria-hidden="true" />
            </button>
          </>)}
        </div>
      )}

      {toolbar && !compact && (
      <div className="rd-toolbar" style={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', padding: '5px 8px', borderTop: `1px solid ${NX.border2}` }}>
        {/* First in the row, so on a phone (where the row wraps) the mic is
            the first thing under the thumb. */}
        {dictateOk && dictateButton && (
          <Btn icon={Mic} label={dictation.listening ? 'Stop Dictating' : 'Dictate - type what you say'} active={dictation.listening} danger
            onClick={() => {
              if (dictation.listening) { dictation.stop(); return; }
              // Not in the box yet: the words go after what is already there.
              if (!editor.isFocused) editor.view.dispatch(editor.state.tr.setSelection(Selection.atEnd(editor.state.doc)));
              dictation.start();
            }} />
        )}
        {voiceOk && !short && (
          <Btn icon={AudioLines} label={voice.recording ? 'Stop and Add the Voice Note' : 'Record a Voice Note'} active={voice.recording} danger
            onClick={() => { setWaitForStop(false); if (voice.recording) voice.stop(); else voice.start(); }} />
        )}
        {((dictateOk && dictateButton) || (voiceOk && !short)) && <Divider />}
        {!short && (<>
        <span ref={addRef} style={{ display: 'inline-flex' }}>
          <Btn icon={Plus} label="Attach" active={addOpen} onClick={() => setAddOpen((o) => !o)} />
          {/* Portaled: the editor frame and the modal/drawer body around it
              both clip, and the toolbar sits at the frame's bottom edge. */}
          <AnchoredMenu anchorRef={addRef} open={addOpen} onClose={() => setAddOpen(false)}
            style={{ width: 190, background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4 }}>
            {onAttachFile && (
              <button type="button" onClick={() => { setAddOpen(false); fileRef.current?.click(); }}
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 8px', border: 'none', background: 'transparent', borderRadius: 6, cursor: 'pointer', fontSize: 13, color: NX.ink, fontFamily: FONT, textAlign: 'left' }}>
                <Paperclip size={14} style={{ color: NX.dim }} />Attach File…
              </button>
            )}
            <button type="button" onClick={() => { setAddOpen(false); imageRef.current?.click(); }}
              style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '7px 8px', border: 'none', background: 'transparent', borderRadius: 6, cursor: 'pointer', fontSize: 13, color: NX.ink, fontFamily: FONT, textAlign: 'left' }}>
              <ImagePlus size={14} style={{ color: NX.dim }} />Insert image…
            </button>
            <div style={{ padding: '4px 8px 2px', fontSize: 11, color: NX.faint }}>or press Ctrl+V to paste</div>
          </AnchoredMenu>
        </span>
        {/* `multiple`: a batch of photos is picked in one go. Uploaded one after
            another (not in parallel) so they land in the order they were picked. */}
        <input ref={fileRef} type="file" multiple style={{ display: 'none' }}
          onChange={async (e) => { const fs = [...(e.target.files || [])]; e.target.value = ''; for (const f of fs) await attach(f); }} />
        <input ref={imageRef} type="file" accept="image/*" multiple style={{ display: 'none' }}
          onChange={async (e) => { const fs = [...(e.target.files || [])]; e.target.value = ''; if (onStageFiles) { if (fs.length) onStageFiles(fs); return; } for (const f of fs) await insertImage(f); }} />
        {onStageFiles && (
          <>
            <Btn icon={Paperclip} label="Attach Files" onClick={() => stageRef.current?.click()} />
            <input ref={stageRef} type="file" multiple style={{ display: 'none' }}
              onChange={(e) => { const fs = [...(e.target.files || [])]; e.target.value = ''; if (fs.length) onStageFiles(fs); }} />
          </>
        )}

        <Divider />
        <Btn icon={Undo2} label="Undo" disabled={!can?.undo().run} onClick={() => editor.chain().focus().undo().run()} />
        <Btn icon={Redo2} label="Redo" onClick={() => editor.chain().focus().redo().run()} />
        <Divider />
        </>)}
        <Btn icon={Bold} label="Bold" active={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()} />
        <Btn icon={Italic} label="Italic" active={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()} />
        {!short && (<>
        <Btn icon={UnderlineIcon} label="Underline" active={editor.isActive('underline')} onClick={() => editor.chain().focus().toggleUnderline().run()} />
        <Btn icon={Highlighter} label="Highlight" active={editor.isActive('highlight')} onClick={() => editor.chain().focus().toggleHighlight().run()} />
        <Btn icon={Strikethrough} label="Strikethrough" active={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()} />
        </>)}
        <Divider />
        <Btn icon={List} label="Bulleted list" active={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()} />
        <Btn icon={ListOrdered} label="Numbered list" active={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()} />
        {!short && <Btn icon={IndentIncrease} label="Indent list item" onClick={() => editor.chain().focus().sinkListItem('listItem').run()} />}
        <Divider />
        <Btn icon={Link2} label="Link" active={editor.isActive('link')} onClick={setLink} />
        {!short && (<>
        <Btn icon={Code} label="Inline code" active={editor.isActive('code')} onClick={() => editor.chain().focus().toggleCode().run()} />
        <Btn icon={SquareCode} label="Code block" active={editor.isActive('codeBlock')} onClick={() => editor.chain().focus().toggleCodeBlock().run()} />
        {/* Only where the server says Rephrase works (aiStatus.js): with Nexus
            AI off the button could only answer "isn't configured". */}
        {aiOn && (<>
        <Divider />
        <Btn icon={ai?.busy ? Loader2 : Sparkles} label="Rephrase with AI" disabled={ai?.busy} onClick={rephrase} />
        </>)}
        </>)}
      </div>
      )}
    </div>
  );
}
