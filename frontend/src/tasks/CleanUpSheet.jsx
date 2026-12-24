// Clean Up (12/10/2026, Tasks Round 4): the Overdue group in My Tasks, one
// task at a time. Each task gets one of Done, New Date, Hand Off or Delete -
// or Skip - and the next one comes up. NOTHING changes until a button is
// pressed; every change goes through the store's own calls (a later date
// that needs approval is still sent as a request, a delete still goes to the
// Trash with its Undo). The list is the overdue tasks when the sheet opened,
// so a change elsewhere never reshuffles it under the person's hands.
// The 11/17 look: a title, one sentence, buttons - no boxes, no pills.
import { useState } from 'react';
import { Check, Trash2, ExternalLink } from 'lucide-react';
import { NX, FONT, btn } from './theme';
import { Modal, DateField, PersonSelect } from './components';
import { daysOverdue, fmtDate, taskAssignees, todayISO } from './lib';
import { word, cleanUpSummary } from './cleanUpWords';

export default function CleanUpSheet({ tasks, store, people, myEmail, onOpen, onClose }) {
  // The ids when the sheet opened; each is read live from the store.
  const [ids] = useState(() => tasks.map((t) => t.id));
  const [at, setAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tally, setTally] = useState({ done: 0, moved: 0, handed: 0, deleted: 0, skipped: 0 });
  const today = todayISO();

  // Skip ids that left the list some other way (done, deleted elsewhere).
  const live = (i) => {
    const t = store.taskById?.[ids[i]];
    return t && !t.completed ? t : null;
  };
  let i = at;
  while (i < ids.length && !live(i)) i += 1;
  const task = i < ids.length ? live(i) : null;
  const left = ids.slice(i).filter((_, k) => live(i + k)).length;

  const others = task ? taskAssignees(task).filter((e) => e !== myEmail) : [];

  const act = async (kind, run) => {
    if (busy || !task) return;
    setBusy(true); setError('');
    try {
      await run();
      setTally((x) => ({ ...x, [kind]: x[kind] + 1 }));
      setAt(i + 1);
    } catch (e) {
      setError(e?.message || 'That did not save. Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  // The list's own Mark Complete (its Undo toast, a recurring task's next one).
  const done = () => act('done', () => store.toggleComplete(task));
  const move = (v) => { if (v && v >= today) act('moved', () => store.updateTask(task.id, { dueOn: v })); };
  const handOff = (email) => {
    if (!email || email === myEmail) return;
    const rest = taskAssignees(task).filter((x) => x !== myEmail && x !== email);
    act('handed', () => store.updateTask(task.id, { assigneeIds: [email, ...rest] }));
  };
  const remove = () => act('deleted', () => store.deleteTask(task.id));
  const skip = () => { setTally((x) => ({ ...x, skipped: x.skipped + 1 })); setAt(i + 1); };

  const late = task ? daysOverdue(task, today) : 0;
  const linkBtn = { background: 'transparent', border: 'none', cursor: 'pointer', color: NX.blueInk, fontWeight: 600, fontSize: 13, fontFamily: FONT, padding: '6px 4px' };

  return (
    <Modal title="Clean Up Overdue Tasks" onClose={onClose} width="560px" minHeight="0">
      <div style={{ fontFamily: FONT, display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 2px' }}>
        {!task ? (
          <>
            <p style={{ margin: 0, fontSize: 18, fontWeight: 700, color: NX.ink }}>You are through the overdue list.</p>
            <p style={{ margin: 0, fontSize: 14, color: NX.dim }}>{cleanUpSummary(tally)}</p>
            <div><button type="button" onClick={onClose} style={btn('primary')}>Close</button></div>
          </>
        ) : (
          <>
            <p style={{ margin: 0, fontSize: 13, color: NX.dim }}>
              {ids.length > 1 ? `${ids.length - left + 1} of ${ids.length}. ` : ''}Nothing changes until you press a button.
            </p>
            <div style={{ display: 'grid', gap: 6 }}>
              <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: NX.ink, lineHeight: 1.3 }}>{task.title}</h3>
              <p style={{ margin: 0, fontSize: 14, color: NX.dim }}>
                Due {fmtDate(task.dueOn)} - <span style={{ color: NX.red, fontWeight: 600 }}>{word(late, 'day', 'days')} late</span>
                {task.projectId ? ` - ${store.projectName(task.projectId)}` : ''}
                {others.length ? ` - also with ${others.map(store.nameOf).join(', ')}` : ''}
              </p>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
              <button data-nx-keeps="" type="button" onClick={done} disabled={busy} style={{ ...btn('primary'), opacity: busy ? 0.6 : 1 }}>
                <Check size={15} /> Done
              </button>
              <DateField value="" onChange={move} noPast quick placeholder="New Date" title="Pick a new due date" disabled={busy}
                style={{ ...btn('outline'), minWidth: 128 }} />
              <PersonSelect value="" onChange={handOff} people={people.filter((p) => p.email !== myEmail)} placeholder="Hand Off"
                allowNone={false} disabled={busy} ariaLabel="Hand off to" style={{ minWidth: 150 }} />
              <button type="button" onClick={remove} disabled={busy} style={{ ...btn('ghost'), color: NX.red }}>
                <Trash2 size={15} /> Delete
              </button>
            </div>
            {error && <p role="alert" style={{ margin: 0, fontSize: 13, color: NX.red }}>{error}</p>}
            <div style={{ display: 'flex', gap: 12, borderTop: `1px solid ${NX.border2}`, paddingTop: 10 }}>
              <button type="button" onClick={skip} disabled={busy} style={linkBtn}>Skip for Now</button>
              <button type="button" onClick={() => onOpen(task.id)} style={{ ...linkBtn, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <ExternalLink size={13} /> Open Task
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
