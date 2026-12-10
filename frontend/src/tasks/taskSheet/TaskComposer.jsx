// The comment box at the foot of a task's conversation on a computer (Tasks
// Round 2): always in view, never behind a tab. It is the box the Overview
// and the Comments tab had - the same draft (taskDrafts.js, so closing the
// sheet with unsent words asks Keep Editing / Discard, Neil, Oct 29 2026),
// @mentions, record links, voice notes, "Assign to", files staged from the
// toolbar's paperclip or pasted with Ctrl+V, and the Comment button that
// carries its own answer (ui/LoadingButton).
import { forwardRef, useState } from 'react';
import { NX, btn } from '../theme';
import { usePeople } from '../components';
import RichDescription, { isEmptyDoc } from '../RichDescription';
import LoadingButton, { usePressed } from '../../ui/LoadingButton';
import { STOP_VOICE_FIRST } from '../../lib/voice';
import {
  useCommentDraft, useCommentUploads, useFailureLine, commentFailure, onPasteStage,
  PendingAttachments, FailedUploads, AssignToggle,
} from '../TaskDetailDrawer';

const TaskComposer = forwardRef(function TaskComposer({ task, nameOf, addComment, onPosted, reloadAttachments, canComment = true }, ref) {
  const { body, setBody, pending, setPending, assignTo, setAssignTo, clear: clearComment } = useCommentDraft(task.id);
  const people = usePeople();
  const [busy, setBusy] = useState(false);
  // Why the comment did not post - said under the box, the words stay in it.
  const [postError, setPostError] = useFailureLine(task.id);
  // A voice note still recording in the box: Comment waits for Stop.
  const [voiceRec, setVoiceRec] = useState(false);
  const uploads = useCommentUploads(task.id, reloadAttachments || (() => {}));

  // The button's ring and check: the box emptying is what says it posted.
  const pressed = usePressed(busy, isEmptyDoc(body));
  const submit = async () => {
    if (isEmptyDoc(body) || busy) return;
    pressed.press('post');
    setBusy(true);
    setPostError('');
    let c;
    try {
      c = await addComment(task.id, body, assignTo ? { assignee_email: assignTo } : {});
    } catch (e) {
      setPostError(commentFailure(e));
      setBusy(false);
      return;
    }
    try {
      // Cleared once it posted - a refused comment keeps its words.
      const files = pending;
      clearComment();
      if (files.length) await uploads.upload(c.id, files);
      onPosted?.();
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
      {/* data-nx-noguard: the draft store and the sheet's own prompt look
          after this box, so the app-wide dialog guard does not ask too. */}
      <div data-nx-noguard onPaste={(e) => onPasteStage(e, setPending)}>
        <RichDescription value={body} onChange={setBody} onSubmit={submit}
          mentionPeople={people} recordLinks minHeight={56} placeholder="Write a comment…"
          onStageFiles={(fs) => setPending((p) => [...p, ...fs])} onRecordingChange={setVoiceRec} />
      </div>
      <PendingAttachments files={pending} setFiles={setPending} />
      <FailedUploads failed={uploads.failed} onRetry={uploads.retry} onDismiss={uploads.dismiss} />
      {postError && <div role="alert" style={{ fontSize: 12, color: NX.redInk, marginTop: 6 }}>{postError}</div>}
      <div className="tsk-crow">
        <span className="tsk-hint">
          Type <b>@</b> to mention someone - they&apos;ll get an email. Attach with the paperclip, or press Ctrl+V to paste a screenshot. ⌘/Ctrl+Enter to post.
        </span>
        <AssignToggle value={assignTo} onChange={setAssignTo} people={people} nameOf={nameOf} />
        <LoadingButton className="" {...pressed.of('post')} onClick={submit} disabled={off} title={voiceRec ? STOP_VOICE_FIRST : undefined}
          busyLabel="Posting…" doneLabel="Posted"
          style={{ ...btn('primary'), opacity: off ? 0.5 : 1, flexShrink: 0 }}>
          {assignTo ? 'Assign Comment' : 'Comment'}
        </LoadingButton>
      </div>
    </div>
  );
});

export default TaskComposer;
