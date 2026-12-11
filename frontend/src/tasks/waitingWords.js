// Waiting On Others' words and its Nudge (Tasks Round 4, 12/10/2026) - kept
// apart from the view so Tasks Home can use them too.
import { taskAssignees, dueWords, daysOverdue, todayISO } from './lib';
import { draftKey, getDraft, hasWords, setDraft } from './taskDrafts';

const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The comment Nudge leaves in the task's comment box: an @mention of each
 *  person it is with (the comment box's own mention markup, a mailto link,
 *  so posting it tells them), then the question. Words already typed there
 *  are never replaced. */
export function nudgeDraft(task, nameOf) {
  const key = draftKey(task.id, 'comment');
  if (hasWords(getDraft(key))) return false;
  const tags = taskAssignees(task)
    .map((e) => `<a href="mailto:${esc(e)}">@${esc(nameOf(e))}</a>`).join(' ');
  setDraft(key, { taskId: task.id, kind: 'comment' }, { text: `<p>${tags} where does this stand?</p>` });
  return true;
}

/** "Due 12/07/2026 - 3 days late" and the like, for a row's second line. */
export function waitWords(task, today = todayISO()) {
  if (!task.dueOn) return { text: 'No due date', late: false };
  const late = daysOverdue(task, today);
  if (late) return { text: `${late} ${late === 1 ? 'day' : 'days'} late`, late: true };
  const w = dueWords(task.dueOn);
  return { text: w === 'Today' || w === 'Tomorrow' ? `Due ${w.toLowerCase()}` : `Due ${w}`, late: false };
}
