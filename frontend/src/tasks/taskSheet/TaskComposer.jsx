// The comment box at the foot of a task's conversation on a computer (Tasks
// Round 2): always in view, never behind a tab. It is the box the Overview
// and the Comments tab had - the same draft (taskDrafts.js, so closing the
// sheet with unsent words asks Keep Editing / Discard, Neil, Oct 29 2026),
// @mentions, record links, voice notes, "Assign to", files staged from the
// paperclip or pasted with Ctrl+V, and the Comment button that carries its
// own answer (ui/LoadingButton).
//
// It is the ticket's reply box (12/11/2026, TicketComposer.jsx): the words
// over ONE row - attach (a file or a voice note), formatting (the toolbar
// only while it is on), dictation, Assign To and Comment.
import { forwardRef, useEffect, useRef, useState } from 'react';
import { AudioLines, Mic, Paperclip, Square, Type, X } from 'lucide-react';
import { NX, btn } from '../theme';
import { usePeople } from '../components';
import RichDescription, { isEmptyDoc } from '../RichDescription';
import AnchoredMenu from '../../components/AnchoredMenu';
import LoadingButton, { usePressed } from '../../ui/LoadingButton';
import { canDictate, canRecord, clock, useVoiceRecorder, STOP_VOICE_FIRST } from '../../lib/voice';
import {
  useCommentDraft, useCommentUploads, useFailureLine, commentFailure, onPasteStage,
  PendingAttachments, FailedUploads, AssignToggle, NotReachedLine,
} from '../TaskDetailDrawer';

const TaskComposer = forwardRef(function TaskComposer({ task, nameOf, addComment, onPosted, reloadAttachments, canComment = true, notReached = '' }, ref) {
  const { body, setBody, pending, setPending, assignTo, setAssignTo, clear: clearComment, restore } = useCommentDraft(task.id);
  const people = usePeople();
  const [busy, setBusy] = useState(false);
  // Why the comment did not post - said under the box, the words stay in it.
  const [postError, setPostError] = useFailureLine(task.id);
  // A voice note still recording - from the attach menu or the formatting
  // toolbar's own button: Comment waits for Stop.
  const [boxRec, setBoxRec] = useState(false);
  const uploads = useCommentUploads(task.id, reloadAttachments || (() => {}));
  const [format, setFormat] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const editorHandle = useRef(null);
  const attachBtn = useRef(null);
  const fileRef = useRef(null);
  const stage = (fs) => setPending((p) => [...p, ...fs]);
  // A voice note is a file like any other: it goes up with the comment.
  // It belongs to the task it was started on: stepping to another one ends the
  // recording there and then, and the clip waits in that task's box.
  const stageOnItsTask = useRef(stage);
  const shownId = useRef(task.id);
  const voice = useVoiceRecorder((f) => stageOnItsTask.current([f]), { keepOnLeave: true });
  const { stop: stopVoice } = voice;
  useEffect(() => { shownId.current = task.id; return () => stopVoice(); }, [task.id, stopVoice]);
  const recordVoice = async () => {
    stageOnItsTask.current = stage;
    await voice.start();
    // Stepped away while the browser was asking for the microphone.
    if (shownId.current !== task.id) voice.cancel();
  };
  const voiceRec = boxRec || voice.recording;

  // The button's ring and check. Not the box emptying: it empties when the
  // comment is sent, and may hold the next one by the time that posts.
  const [posted, setPosted] = useState(false);
  const pressed = usePressed(busy, posted);
  const submit = async () => {
    // Ctrl+Enter mid-recording waits too, or the note would ride on the next
    // comment once Stop is pressed.
    if (isEmptyDoc(body) || busy || voiceRec) return;
    pressed.press('post');
    setBusy(true);
    setPosted(false);
    setPostError('');
    // The box empties now, so what is typed while this posts is the next
    // comment; refused, the words come back in front of it.
    const sent = { text: body, assignTo, files: pending };
    clearComment();
    let c;
    try {
      c = await addComment(task.id, sent.text, assignTo ? { assignee_email: assignTo } : {});
    } catch (e) {
      restore(sent);
      setPostError(commentFailure(e));
      setBusy(false);
      return;
    }
    setPosted(true);
    try {
      if (sent.files.length) await uploads.upload(c.id, sent.files);
      onPosted?.(c);
    } catch { /* a failed upload is listed under the box (FailedUploads) */ } finally { setBusy(false); }
  };

  if (!canComment) {
    return (
      <div className="tsk-compw" data-testid="task-composer">
        <div style={{ fontSize: 13, color: NX.faint }}>Only people who can comment on this task can write here.</div>
      </div>
    );
  }
  const off = isEmptyDoc(body) || busy || voiceRec;
  return (
    <div className="tsk-compw" data-testid="task-composer" ref={ref}>
      <div className="tsk-comp">
        {/* data-nx-noguard: the draft store and the sheet's own prompt look
            after this box, so the app-wide dialog guard does not ask too. */}
        <div data-nx-noguard onPaste={(e) => onPasteStage(e, setPending)} className="tsk-comp-box">
          <RichDescription key={task.id} value={body} onChange={setBody} onSubmit={submit}
            mentionPeople={people} recordLinks minHeight={44} placeholder="Write a comment - @ to mention someone"
            toolbar={format} short bare dictateButton={false} handleRef={editorHandle} onDictationChange={setDictating}
            onStageFiles={stage} onRecordingChange={setBoxRec} keepVoiceOnLeave />
        </div>
        <div className="tsk-comp-under">
          <PendingAttachments files={pending} setFiles={setPending} />
          <FailedUploads failed={uploads.failed} onRetry={uploads.retry} onDismiss={uploads.dismiss} />
          {postError && <div role="alert" style={{ fontSize: 12, color: NX.redInk, marginTop: 6 }}>{postError}</div>}
          <NotReachedLine text={notReached} />
        </div>
        {(voice.recording || voice.error) && (
          <div className={`tsk-status${voice.error ? ' is-bad' : ''}`} role={voice.error ? 'alert' : 'status'}>
            {voice.error || (<>
              <span aria-hidden="true" className="tsk-rec-dot" />
              <span className="tsk-rec-clock">Recording a Voice Note {clock(voice.seconds)}</span>
              <button type="button" className="tsk-tool" onClick={voice.stop}><Square size={11} aria-hidden="true" /> Stop</button>
              <button type="button" className="tsk-tool" onClick={voice.cancel} aria-label="Cancel the Voice Note" title="Cancel"><X size={14} aria-hidden="true" /></button>
            </>)}
          </div>
        )}
        <div className="tsk-crow">
          <button ref={attachBtn} type="button" className="tsk-tool" aria-label="Attach" title="Attach a file or a voice note"
            aria-haspopup="menu" aria-expanded={attachOpen} onClick={() => setAttachOpen((o) => !o)}>
            <Paperclip size={16} aria-hidden="true" />
          </button>
          <AnchoredMenu anchorRef={attachBtn} open={attachOpen} onClose={() => setAttachOpen(false)} className="tsk-menu">
            <button type="button" role="menuitem" className="tsk-menu-row" onClick={() => { setAttachOpen(false); fileRef.current?.click(); }}>
              <Paperclip size={15} aria-hidden="true" /> Attach File
            </button>
            {canRecord() && (
              <button type="button" role="menuitem" className="tsk-menu-row" disabled={voiceRec} onClick={() => { setAttachOpen(false); recordVoice(); }}>
                <AudioLines size={15} aria-hidden="true" /> Record a Voice Note
              </button>
            )}
            <div className="tsk-menu-hint">Saved to Attachments with your comment. Or press Ctrl+V to paste a screenshot.</div>
          </AnchoredMenu>
          <input ref={fileRef} type="file" multiple style={{ display: 'none' }}
            onChange={(e) => { const fs = Array.from(e.target.files || []); e.target.value = ''; stage(fs); }} />
          <button type="button" className="tsk-tool" aria-label="Formatting" title="Formatting" aria-pressed={format} onClick={() => setFormat((f) => !f)}>
            <Type size={16} aria-hidden="true" />
          </button>
          {canDictate() && (
            <button type="button" className={`tsk-tool${dictating ? ' is-on' : ''}`} aria-pressed={dictating}
              aria-label={dictating ? 'Stop Dictating' : 'Dictate - type what you say'} title={dictating ? 'Stop Dictating' : 'Dictate - type what you say'}
              onClick={() => editorHandle.current?.toggleDictation?.()}>
              <Mic size={16} aria-hidden="true" />
            </button>
          )}
          <span className="tsk-grow" />
          <AssignToggle value={assignTo} onChange={setAssignTo} people={people} nameOf={nameOf} />
          <LoadingButton className="" {...pressed.of('post')} onClick={submit} disabled={off} title={voiceRec ? STOP_VOICE_FIRST : '⌘/Ctrl+Enter to post'}
            busyLabel="Posting…" doneLabel="Posted"
            style={{ ...btn('primary'), opacity: off ? 0.5 : 1, flexShrink: 0 }}>
            {assignTo ? 'Assign Comment' : 'Comment'}
          </LoadingButton>
        </div>
      </div>
    </div>
  );
});

export default TaskComposer;
