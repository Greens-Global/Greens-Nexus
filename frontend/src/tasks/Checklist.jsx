// Task Module - the checklist inside a task (Oct 2026): the small steps that
// do not deserve to be subtasks. Flat, ordered lines; tick, rename, hand to
// a person, drag to reorder, paste a list to add several at once. The
// backend (routers/tasks.py, /tasks/{id}/checklist) keeps the task row's
// checklistTotal / checklistDone in step, and every write here hands the
// returned task back to the store so list rows and board cards update
// without a refetch.
// Convert to Subtask (Oct 22 2026): a line's "..." menu turns it into a
// subtask of the task (one server call - the line goes, the subtask arrives
// in the Subtasks list), with a toast whose Open steps into it.
import { useRef, useState } from 'react';
import { CheckCircle2, Circle, ListTree, MoreHorizontal, Plus, X } from 'lucide-react';
import { draftKey, useTaskDraft } from './taskDrafts';
import { useTaskRows } from './useTaskRows';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { HOLD_RECORD_MS } from '../ui/HoldButton';
import { useTasks } from './TasksContext';
import { NX, FONT, btn } from './theme';
import { PersonDot, SelectMenu } from './components';
import { itemsFromPaste } from './lib';
import ReorderList from '../ui/ReorderList';

const fetchChecklist = async (id) => api.getTaskChecklist(id);

/** A line's "..." menu. Only rendered for the people who may convert it. */
function ItemMenu({ item, onConvert }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  return (
    <span ref={ref} style={{ display: 'inline-flex', flexShrink: 0 }}>
      <button type="button" aria-label={`Actions for ${item.title}`} title="More" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((v) => !v)} style={{ ...btn('ghost'), padding: 2, color: NX.faint }}>
        <MoreHorizontal size={14} />
      </button>
      {open && (
        <SelectMenu anchorRef={ref} onClose={() => setOpen(false)} minWidth={190}>
          <div role="menu" style={{ padding: 4 }}>
            <button type="button" role="menuitem" className="nx-menu-row" onClick={() => { setOpen(false); onConvert(item); }}
              style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', padding: '7px 9px', borderRadius: 7, border: 'none', cursor: 'pointer', fontSize: 13, fontFamily: FONT, color: NX.ink, background: 'transparent' }}>
              <ListTree size={14} /> Convert to Subtask
            </button>
          </div>
        </SelectMenu>
      )}
    </span>
  );
}

/**
 * canEdit: may add / rename / reorder / delete (project editor). Anyone who
 * can see the task can tick a line that names them; the server enforces it,
 * this only decides what the row offers. canConvert: may turn a line into a
 * subtask (editor of the task AND of its project - the Add Subtask rule -
 * and never on an HR checklist task); onOpenTask(id) opens the new subtask.
 */
// `desk` (the computer's task sheet, 12/11/2026): the heading carries the
// count, so no progress bar here; a row's assign circle (when nobody has the
// step) and its "..." show on hover; the add row is a plus and words.
export default function Checklist(props) {
  return <TaskChecklist key={props.task?.id} {...props} />;
}

// A reorder changes positions only. Keep current row contents and include
// rows added since the move began.
function inOrder(rows, ids) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const result = [];
  for (const id of ids) {
    if (byId.has(id)) result.push(byId.get(id));
    byId.delete(id);
  }
  return [...result, ...byId.values()];
}

function TaskChecklist({ task, people = [], canEdit = true, canConvert = false, onOpenTask = null, autoFocusAdd = false, desk = false }) {
  const { applyServerTask, nameOf, myEmail, convertChecklistItem, offerUndo } = useTasks();

  // The line being typed is kept per task (taskDrafts.js): another tab or
  // closing the drawer used to wipe it.
  const [lineDraft, setLineDraft, clearLine] = useTaskDraft(draftKey(task?.id, 'checklist'), { taskId: task?.id, kind: 'checklist' });
  const draft = lineDraft.text || '';
  const setDraft = (v) => (v ? setLineDraft({ text: v }) : clearLine());
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState('');
  const [error, setError] = useState('');
  // Lines the server did not take, kept for Try Again: { list, why }. The
  // box is emptied the moment a line is entered, so a failed save used to
  // lose them - a pasted list most of all.
  const [unsaved, setUnsaved] = useState(null);
  // A new name the server did not take, kept the same way: { item, words, why }.
  const [notRenamed, setNotRenamed] = useState(null);
  const taskId = task?.id;

  const revision = `${task?.checklistTotal}:${task?.checklistDone}`;
  const { rows, commit: setItems, readFailed, reload } = useTaskRows(fetchChecklist, taskId, revision);
  const [pending, setPending] = useState({});
  const [order, setOrder] = useState(null);
  const shown = rows?.filter(row => pending[row.id] !== null)
    .map(row => ({ ...row, ...pending[row.id] }));
  const items = order && shown ? inOrder(shown, order) : shown;
  const stage = (id, patch) => setPending(prev => ({ ...prev, [id]: patch }));
  const finish = (id) => setPending(prev => {
    const next = { ...prev };
    delete next[id];
    return next;
  });
  const forget = (id) => setItems(prev => prev.filter(row => row.id !== id));
  const retryNotice = readFailed && <div role="alert">Checklist could not be loaded. {rows?.length > 0 && 'Showing the last loaded steps. '}
    <button type="button" onClick={reload} style={btn('outline')}>Retry</button></div>;

  const fail = (e) => {
    setError(e?.message || 'That did not save. Try again.');
    // A lost response can follow a committed write. Read back that outcome.
    if (e?.isNetworkError || e?.status >= 500) reload();
  };
  const takeTask = (res) => { if (res?.task) applyServerTask(res.task); };

  const send = async (list) => {
    setError('');
    try {
      const res = await api.addTaskChecklistItems(taskId, list.length === 1 ? { title: list[0] } : { title: '', titles: list });
      setItems(prev => [...new Map([...prev, ...(res.items || [])].map(row => [row.id, row])).values()]);
      takeTask(res);
    } catch (e) {
      setUnsaved((u) => ({ list: [...(u?.list || []), ...list], why: e?.message || '' }));
    }
  };
  const add = (titles) => {
    const list = (titles || [draft]).map((s) => s.trim()).filter(Boolean);
    if (!list.length) return;
    setDraft('');
    send(list);
  };
  // Try Again sends the kept lines; what is in the box now stays there.
  const tryAgain = () => { const list = unsaved?.list || []; setUnsaved(null); if (list.length) send(list); };

  const update = async (item, patch) => {
    stage(item.id, patch.assignee_email === undefined ? patch : { assigneeId: patch.assignee_email });
    try {
      const res = await api.updateTaskChecklistItem(item.id, patch);
      setItems((prev) => prev.map((i) => (i.id === item.id ? res.item : i)));
      takeTask(res);
    } catch (e) { fail(e); } finally { finish(item.id); }
  };

  const remove = async (item) => {
    stage(item.id, null);
    try {
      const res = await api.deleteTaskChecklistItem(item.id);
      forget(item.id);
      takeTask(res);
    } catch (e) { fail(e); throw e; } finally { finish(item.id); }
  };
  // A removed line is gone for good (no Trash, no Undo), so the X asks with a
  // press and hold (ui/HoldButton.jsx) - one stray click used to remove it.
  const askRemove = (item) => dialog.confirm(`Remove "${item.title}" from the checklist? This cannot be undone.`, {
    title: 'Remove From Checklist?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Remove', doneText: 'Removed',
    onConfirm: () => remove(item),
  });

  const convert = async (item) => {
    stage(item.id, null);
    setError('');
    try {
      const r = await convertChecklistItem(item.id);
      forget(item.id);
      const id = r?.subtask?.id;
      offerUndo?.('Converted to a subtask', id && onOpenTask ? () => onOpenTask(id) : null, 'Open');
    } catch (e) {
      // A line someone else already removed or converted (409) stays gone.
      if (e?.status === 409) { forget(item.id); setError(e.message || 'That item is no longer there.'); return; }
      fail(e);
    } finally { finish(item.id); }
  };

  const reorder = async (next) => {
    const ids = next.map(row => row.id);
    setOrder(ids);
    setError('');
    try {
      const saved = await api.reorderTaskChecklist(taskId, ids);
      setItems(prev => inOrder(prev, saved.map(row => row.id)));
    } catch (e) { fail(e); } finally { setOrder(null); }
  };

  const rename = async (item, words) => {
    setNotRenamed(null);
    stage(item.id, { title: words });
    try {
      const res = await api.updateTaskChecklistItem(item.id, { title: words });
      setItems((prev) => prev.map((i) => (i.id === item.id ? res.item : i)));
      takeTask(res);
    } catch (e) {
      setNotRenamed({ item, words, why: e?.message || '' });
      if (e?.isNetworkError || e?.status >= 500) reload();
    } finally { finish(item.id); }
  };
  const commitRename = (item) => {
    const v = editText.trim();
    setEditingId(null);
    if (v && v !== item.title) rename(item, v);
  };

  if (!items) return retryNotice || <div style={{ fontSize: 13, color: NX.faint, padding: '4px 0' }}>Loading checklist…</div>;
  const done = items.filter((i) => i.done).length;

  return (
    <div data-testid="checklist">
      {retryNotice}
      {!desk && items.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <div style={{ flex: 1, height: 5, borderRadius: 999, background: NX.border2 || NX.border, overflow: 'hidden' }}>
            <div style={{ width: `${Math.round((done / items.length) * 100)}%`, height: '100%', background: done === items.length ? NX.green : NX.blue, transition: 'width 0.2s' }} />
          </div>
          <span style={{ fontSize: 12, color: NX.faint, whiteSpace: 'nowrap' }}>{done}/{items.length}</span>
        </div>
      )}
      <ReorderList items={items} getKey={(i) => i.id} onReorder={reorder} gap={1} label="checklist item" disabled={!canEdit} busy={!!order || Object.keys(pending).length > 0}
        renderItem={(item, handle) => {
          const mine = item.assigneeId && item.assigneeId === myEmail;
          const canTick = !pending[item.id] && (canEdit || mine);
          return (
            <div inert={!!pending[item.id]} aria-busy={!!pending[item.id]} className={desk ? 'tsk-check-row' : undefined} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 4px', borderRadius: 7, background: 'transparent' }}
              onMouseEnter={(e) => { e.currentTarget.style.background = NX.hover; e.currentTarget.querySelector('[data-x]')?.style.setProperty('opacity', '1'); }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.querySelector('[data-x]')?.style.setProperty('opacity', '0'); }}>
              {handle}
              <button type="button" disabled={!canTick} aria-label={item.done ? 'Mark not done' : 'Mark done'} onClick={() => update(item, { done: !item.done })}
                style={{ border: 'none', background: 'transparent', cursor: canTick ? 'pointer' : 'default', padding: 0, display: 'flex', color: item.done ? NX.green : NX.faint }}>
                {item.done ? <CheckCircle2 size={16} /> : <Circle size={16} />}
              </button>
              {editingId === item.id ? (
                <input autoFocus value={editText} onChange={(e) => setEditText(e.target.value)} onBlur={() => commitRename(item)}
                  onKeyDown={(e) => { if (e.key === 'Enter') commitRename(item); if (e.key === 'Escape') setEditingId(null); }}
                  style={{ flex: 1, minWidth: 0, border: `1px solid ${NX.blue}`, borderRadius: 6, padding: '3px 6px', fontFamily: FONT, fontSize: 13 }} />
              ) : (
                <span onClick={() => { if (canEdit && !pending[item.id]) { setEditingId(item.id); setEditText(item.title); } }}
                  title={item.done && item.doneBy ? `Done by ${nameOf(item.doneBy)}` : (canEdit ? 'Click to rename' : undefined)}
                  style={{ flex: 1, minWidth: 0, fontSize: 13, color: item.done ? NX.faint : NX.ink, textDecoration: item.done ? 'line-through' : 'none', cursor: canEdit ? 'text' : 'default', overflowWrap: 'anywhere' }}>
                  {item.title}
                </span>
              )}
              <span className={desk && !item.assigneeId ? 'tsk-hov' : undefined} style={{ display: 'inline-flex' }}>
                <PersonDot value={item.assigneeId} people={people} nameOf={nameOf} disabled={!canEdit} onChange={(email) => update(item, { assignee_email: email })} emptyTitle="Hand this step to someone" />
              </span>
              {canEdit && canConvert && <span className={desk ? 'tsk-hov' : undefined} style={{ display: 'inline-flex' }}><ItemMenu item={item} onConvert={convert} /></span>}
              {canEdit && (
                <button type="button" data-x aria-label="Remove item" onClick={() => askRemove(item)}
                  className="nx-touch-reveal" style={{ ...btn('ghost'), padding: 2, color: NX.faint, opacity: 0, transition: 'opacity 0.1s' }}><X size={13} /></button>
              )}
            </div>
          );
        }} />
      {canEdit && (
        <div data-testid="checklist-add" className={desk ? 'tsk-add' : undefined} style={{ display: 'flex', alignItems: 'center', gap: 8, border: `1px dashed ${NX.border}`, borderRadius: 8, padding: '6px 10px', marginTop: items.length ? 6 : 0 }}>
          <Plus size={14} style={{ color: NX.faint, flexShrink: 0 }} />
          <input value={draft} autoFocus={autoFocusAdd} onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') add(); }}
            onPaste={(e) => { const many = itemsFromPaste(e.clipboardData?.getData('text')); if (many) { e.preventDefault(); add(many); } }}
            placeholder={desk ? (items.length ? 'Add a step' : 'Add a step, or paste a list') : items.length ? 'Add an item' : 'Add an item, or paste a list'}
            aria-label="Add checklist item"
            style={{ flex: 1, minWidth: 0, border: 'none', background: 'transparent', fontFamily: FONT, fontSize: 13 }} />
          {draft.trim() && <button type="button" onClick={() => add()} style={{ ...btn('primary'), padding: '5px 10px', fontSize: 12 }}>Add</button>}
        </div>
      )}
      {!readFailed && !canEdit && items.length === 0 && <div style={{ fontSize: 13, color: NX.faint }}>No checklist on this task.</div>}
      {error && <div style={{ fontSize: 12, color: NX.redInk, marginTop: 6 }}>{error}</div>}
      {notRenamed && (
        <div role="alert" data-testid="checklist-not-renamed" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12, color: NX.redInk, marginTop: 6 }}>
          <span>"{notRenamed.item.title}" was not changed to "{notRenamed.words}".{notRenamed.why ? ` ${notRenamed.why}` : ''}</span>
          <button type="button" onClick={() => rename(notRenamed.item, notRenamed.words)} style={{ ...btn('outline'), padding: '3px 8px', fontSize: 12 }}>Try Again</button>
        </div>
      )}
      {unsaved && (
        <div role="alert" data-testid="checklist-unsaved" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12, color: NX.redInk, marginTop: 6 }}>
          <span>
            {unsaved.list.length === 1
              ? `"${unsaved.list[0]}" was not added.`
              : `${unsaved.list.length} ${desk ? 'steps' : 'items'} were not added.`}
            {unsaved.why ? ` ${unsaved.why}` : ''}
          </span>
          <button type="button" onClick={tryAgain} style={{ ...btn('outline'), padding: '3px 8px', fontSize: 12 }}>Try Again</button>
        </div>
      )}
    </div>
  );
}
