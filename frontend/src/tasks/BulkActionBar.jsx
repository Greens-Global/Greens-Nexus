// Floating bar for acting on several selected tasks at once - status, priority,
// assignee, move to project, duplicate, delete. Shared by the project workspace
// (TasksWorkspace) and My Tasks so the two lists batch-edit the same way.
// Renders nothing when the selection is empty; the parent owns `selected`.
import { useLayoutEffect, useRef, useState } from 'react';
import { CalendarDays, Copy, Tag, Trash2, X } from 'lucide-react';
import { bulkFieldsFor, deleteSelectedTasks } from './lib';
import { newBatchId } from './batchPaste';
import { NX, FONT, btn, input as inputStyle } from './theme';
import { SearchSelect } from './components';
import BulkDatesPanel from './BulkDatesPanel';
import { CustomFieldInput } from './TaskDetailDrawer';
import AnchoredMenu from '../components/AnchoredMenu';
import { LabelPill, canonicalLabel, labelKey, labelsInUse, mergeLabelLists, useLabelColors } from './labels';
import { dialog } from '../ui/dialog';

const BAR_MAX = 1180;   // the bar on a computer is never wider than this

const emptyFor = (f) => (f?.type === 'people' || f?.type === 'multiselect' ? [] : f?.type === 'checkbox' ? false : '');
const isBlank = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

export default function BulkActionBar({ selected, clearSel, store, people, lockedProjectId = '', isMobile = false, sections = null }) {
  // The field being set, and the value typed for it, in a small panel over
  // the bar - the value widget is the task drawer's own, so every field type
  // is set the way it is on one task.
  const [fieldId, setFieldId] = useState('');
  const [draft, setDraft] = useState('');
  const fieldRef = useRef(null);
  const [datesOpen, setDatesOpen] = useState(false);
  const datesRef = useRef(null);
  const [labelMode, setLabelMode] = useState('');   // 'add' | 'remove' | ''
  const addLabelRef = useRef(null);
  const removeLabelRef = useRef(null);
  // Copies are made one at a time: a second press meanwhile made a second set.
  const [duplicating, setDuplicating] = useState(false);
  const copying = useRef(false);
  const copyId = useRef({ of: '', id: '' });   // the press being copied, and for which tasks
  // One line on a computer (Neil, 12/22/2026): when the words do not fit the
  // list the bar sits over, Dates, Duplicate and Delete become their icons
  // and the label buttons shorten - they come back once there is room.
  const barRef = useRef(null);
  const fullWidth = useRef(0);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar || isMobile || typeof ResizeObserver === 'undefined') return undefined;
    const host = bar.offsetParent || document.body;
    const check = () => {
      if (!host.clientWidth) return;   // not on screen: nothing to measure
      // ONE measure both ways, the bar's own cap included: judged by the
      // window alone, a bar wider than its cap went compact and back until
      // React stopped the screen.
      const room = Math.min(host.clientWidth - 24, BAR_MAX);
      if (!compact) { fullWidth.current = bar.scrollWidth; if (bar.scrollWidth > room) setCompact(true); }
      else if (fullWidth.current && fullWidth.current <= room) setCompact(false);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(host);
    return () => ro.disconnect();
  }, [compact, isMobile, selected.size]);
  if (!selected.size) return null;
  const { tasks, bulkUpdate } = store;
  const fields = bulkFieldsFor(store.customFields, tasks, selected);
  const field = fields.find((f) => f.id === fieldId) || null;
  const closeField = () => { setFieldId(''); setDraft(''); };
  // Merged into each task's own values server-side (bulk_update), so setting
  // one field leaves the others alone; '' clears just this one.
  const applyField = (value) => {
    if (!field) return;
    bulkUpdate([...selected], { customFieldValues: { [field.id]: value } }).catch(() => {});
    closeField();
    clearSel();
  };
  // SearchSelect's wrapper is minWidth:0 (so it can ellipsize in a table
  // cell); in this row that let it shrink to nothing once the bar ran out of
  // room, and Assign / Move To / Duplicate painted on top of each other
  // (phone, Oct 13 2026). Each picker sits in one of these instead.
  const keep = { display: 'inline-flex', flexShrink: 0 };
  const selStyle = { ...inputStyle, width: 'auto', padding: '5px 8px', background: 'rgba(255,255,255,0.14)', color: '#fff', border: '1px solid rgba(255,255,255,0.3)', flexShrink: 0 };
  const duplicate = async () => {
    if (copying.current) return;
    copying.current = true; setDuplicating(true);
    // In the order the list holds them, made by the server in one go: each
    // copy where its original is, a subtask's under the same main task.
    const picked = tasks.filter((t) => selected.has(t.id));
    // One id per press, kept until the server answered: pressed again after a
    // lost connection, it never makes a second set of copies.
    const ids = picked.map((t) => t.id);
    if (copyId.current.of !== ids.join()) copyId.current = { of: ids.join(), id: newBatchId() };
    try {
      const r = await store.duplicateTasks(ids, copyId.current.id);
      copyId.current = { of: '', id: '' };
      // A copy can be refused - say a project now requires a field the
      // original never had (Oct 13 2026) - and that used to vanish silently.
      const failed = r?.errors || [];
      if (failed.length) {
        dialog.alert(`${failed.length} of ${picked.length} could not be duplicated:\n`
          + failed.slice(0, 5).map((f) => `${f.title ? `"${f.title}": ` : ''}${f.errors?.[0] || 'could not be copied'}`).join('\n'));
      }
      clearSel();
    } catch (e) {
      if (e?.status) copyId.current = { of: '', id: '' };
      dialog.alert(e?.message || 'The tasks could not be duplicated.');
    } finally {
      copying.current = false; setDuplicating(false);
    }
  };
  // Phones: the bar takes the floating MobileTaskBar's slot (the parent hides
  // that bar while anything is selected) - same offset above the module nav,
  // one row that swipes sideways. It used to wrap into a three-row block
  // pinned to the list's bottom with the task bar's "+" sitting on top of it.
  const place = isMobile
    ? { position: 'fixed', left: 12, right: 12, bottom: 'calc(64px + env(safe-area-inset-bottom) + 18px + var(--nx-float-lift, 0px))', zIndex: 2500, padding: '8px 10px' }
    // A computer: as wide as its controls, never wider than the list it sits
    // over (left/right + fit-content - 96vw ignored the left menu and Delete
    // went out of sight, 12/22/2026). `compact` keeps it to that width.
    : { position: 'absolute', left: 12, right: 12, bottom: 22, width: 'fit-content', maxWidth: BAR_MAX, marginInline: 'auto', zIndex: 30, padding: '10px 14px' };
  const word = (text) => (compact ? null : text);
  const iconBtn = (label) => (compact ? { 'aria-label': label, title: label, style: { ...btn('ghost'), color: '#fff', flexShrink: 0, padding: 6 } } : { style: { ...btn('ghost'), color: '#fff', flexShrink: 0 } });
  return (
    /* One row; the sideways scroll is only the last resort for a list too
       narrow even for the icons. */
    <div ref={barRef} className="nx-scroll" style={{ ...place, background: NX.primary, color: '#fff', borderRadius: 12, display: 'flex', alignItems: 'center', gap: 8, boxShadow: '0 10px 30px rgba(0,0,0,0.28)', flexWrap: 'nowrap', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
      <span style={{ fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap', flexShrink: 0 }}>{selected.size} selected</span>
      <select onChange={(e) => { if (e.target.value) { bulkUpdate([...selected], { status: e.target.value }); clearSel(); } }} defaultValue="" style={selStyle}>
        <option value="" disabled>Status…</option>
        {/* Scoped to the project in view - see richlist's groupCtx note. */}
        {(store.statusOrderFor ? store.statusOrderFor(lockedProjectId) : store.statusOrder).map((s) => <option key={s} value={s} style={{ color: NX.ink }}>{store.statusMeta[s]?.label || s}</option>)}
      </select>
      <select onChange={(e) => { if (e.target.value) { bulkUpdate([...selected], { priority: e.target.value }); clearSel(); } }} defaultValue="" style={selStyle}>
        <option value="" disabled>Priority…</option>
        {['urgent', 'high', 'medium', 'low'].map((p) => <option key={p} value={p} style={{ color: NX.ink }}>{p[0].toUpperCase() + p.slice(1)}</option>)}
      </select>
      {/* Bulk assign REPLACES the assignee list with the one person picked -
          the same thing it has always meant, and the only unambiguous
          reading when the selection holds tasks with different people on
          them. Adding somebody alongside is a per-task action, done in the
          drawer. */}
      <span style={keep}>
        <SearchSelect placeholder="Assign…" searchPlaceholder="Search people…"
          buttonStyle={{ ...selStyle, minWidth: compact ? 108 : 132 }} emptyText="No people in the directory."
          options={[{ id: '-', label: 'Unassigned' },
                    ...people.map((p) => ({ id: p.email, label: p.external ? `${p.name} (External)` : p.name, keywords: p.email }))]}
          onPick={(id) => { bulkUpdate([...selected], { assigneeIds: id === '-' ? [] : [id] }); clearSel(); }} />
      </span>
      {/* Move to another project. The server drops the old project's
          section and team on the way (see bulk_update) - both are
          project-scoped, so carrying them over would file the task under a
          group the destination does not have. Archived projects are left
          out: moving work INTO one is nobody's intent. */}
      <span style={keep}>
        <SearchSelect placeholder="Move To…" searchPlaceholder="Search projects…"
          buttonStyle={{ ...selStyle, minWidth: compact ? 112 : 140 }} menuMinWidth={300}
          emptyText="No other projects to move into."
          options={[{ id: '-', label: 'No project' },
                    ...(store.projects || []).filter((p) => !p.archived && p.id !== lockedProjectId)
                      .slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }))
                      .map((p) => ({ id: p.id, label: p.name }))]}
          onPick={(id) => { bulkUpdate([...selected], { projectId: id === '-' ? '' : id }); clearSel(); }} />
      </span>
      {fields.length > 0 && (
        <span ref={fieldRef} style={keep}>
          <SearchSelect placeholder="Set Field…" searchPlaceholder="Search fields…"
            buttonStyle={{ ...selStyle, minWidth: 124 }} emptyText="No fields to set."
            options={fields.map((f) => ({ id: f.id, label: f.name }))}
            onPick={(id) => { setFieldId(id); setDraft(emptyFor(fields.find((f) => f.id === id))); }} />
        </span>
      )}
      <AnchoredMenu anchorRef={fieldRef} open={!!field} onClose={closeField} role="dialog"
        style={{ background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 12, boxShadow: '0 12px 32px rgba(0,0,0,0.2)', padding: 14, minWidth: 280, fontFamily: FONT, color: NX.ink }}>
        {field && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>
              Set {field.name} on {selected.size} {selected.size === 1 ? 'Task' : 'Tasks'}
            </div>
            <CustomFieldInput field={field} value={draft} onChange={setDraft} />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" onClick={() => applyField('')} title={`Clear ${field.name} on the selected tasks`}
                style={{ ...btn('ghost'), fontSize: 13 }}>Clear Value</button>
              <button type="button" onClick={() => applyField(draft)} disabled={isBlank(draft)}
                style={{ ...btn('primary'), fontSize: 13, opacity: isBlank(draft) ? 0.6 : 1 }}>Apply</button>
            </div>
          </div>
        )}
      </AnchoredMenu>
      {/* Dates (Oct 22 2026): shift, set or clear dates on the selection. */}
      {store.bulkDates && (
        <span ref={datesRef} style={keep}>
          <button type="button" onClick={() => setDatesOpen((o) => !o)} aria-expanded={datesOpen}
            aria-label="Dates" title="Change Dates"
            style={{ ...selStyle, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: FONT }}>
            <CalendarDays size={14} />{word('Dates…')}
          </button>
        </span>
      )}
      <AnchoredMenu anchorRef={datesRef} open={datesOpen} onClose={() => setDatesOpen(false)} role="dialog" aria-label="Change Dates"
        style={{ background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 12, boxShadow: '0 12px 32px rgba(0,0,0,0.2)', padding: 14, minWidth: 300, maxWidth: 380, fontFamily: FONT, color: NX.ink }}>
        {datesOpen && (
          <BulkDatesPanel ids={[...selected]} tasks={tasks} store={store}
            onDone={() => { setDatesOpen(false); clearSel(); }} />
        )}
      </AnchoredMenu>
      {/* Labels (Oct 22 2026): added to / taken off each selected task, on
          top of the labels it already has - never replacing them. */}
      {store.bulkLabels && (
        <>
          <span ref={addLabelRef} style={keep}>
            <button type="button" onClick={() => setLabelMode((m) => (m === 'add' ? '' : 'add'))} aria-expanded={labelMode === 'add'}
              aria-label="Add Label" title="Add Label"
              style={{ ...selStyle, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: FONT }}>
              <Tag size={14} />{compact ? '+ Label' : 'Add Label'}
            </button>
          </span>
          <span ref={removeLabelRef} style={keep}>
            <button type="button" onClick={() => setLabelMode((m) => (m === 'remove' ? '' : 'remove'))} aria-expanded={labelMode === 'remove'}
              aria-label="Remove Label" title="Remove Label"
              style={{ ...selStyle, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: FONT }}>
              {compact ? '- Label' : 'Remove Label'}
            </button>
          </span>
        </>
      )}
      <AnchoredMenu anchorRef={labelMode === 'remove' ? removeLabelRef : addLabelRef} open={!!labelMode} onClose={() => setLabelMode('')}
        role="dialog" aria-label={labelMode === 'remove' ? 'Remove Label' : 'Add Label'}
        style={{ background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 12, boxShadow: '0 12px 32px rgba(0,0,0,0.2)', padding: 12, minWidth: 260, maxWidth: 340, fontFamily: FONT, color: NX.ink }}>
        {labelMode && (
          <BulkLabelPanel key={labelMode} mode={labelMode} tasks={tasks} selected={selected}
            onApply={(name) => {
              setLabelMode('');
              store.bulkLabels([...selected], labelMode === 'add' ? { add: [name] } : { remove: [name] }).catch(() => {});
              clearSel();
            }} />
        )}
      </AnchoredMenu>
      {/* Custom grouping's sections (Oct 13 2026): file the selection under
          one at once - "these are the annual ones". */}
      {sections?.sections?.length > 0 && (
        <span style={keep}>
          <SearchSelect placeholder="Move to Section…" searchPlaceholder="Search sections…"
            buttonStyle={{ ...selStyle, minWidth: 150 }} emptyText="No sections yet."
            options={[{ id: '-', label: 'No Section' }, ...sections.sections.map((x) => ({ id: x.id, label: x.name }))]}
            onPick={(id) => { sections.move([...selected], id).catch((e) => dialog.alert(e?.message || 'Could not move the tasks.')); clearSel(); }} />
        </span>
      )}
      <button onClick={duplicate} disabled={duplicating} title="Duplicate the selected tasks" {...iconBtn('Duplicate')}><Copy size={14} />{word('Duplicate')}</button>
      <button onClick={async () => { if (await dialog.confirm(`Delete ${selected.size} task(s)?`, { title: 'Delete Tasks', confirmText: 'Delete', danger: true })) { const ids = [...selected]; clearSel(); deleteSelectedTasks(store, ids).catch(() => {}); } }} {...iconBtn('Delete')}><Trash2 size={15} />{word('Delete')}</button>
      <button onClick={clearSel} title="Clear Selection" aria-label="Clear Selection" style={{ ...btn('ghost'), color: '#fff', padding: 5, flexShrink: 0 }}><X size={16} /></button>
    </div>
  );
}

/** The Add Label / Remove Label picker. Add offers the labels in use (on
 *  tasks this person can open) and, for a name nobody uses yet, creates it -
 *  stored in the existing spelling when one exists. Remove offers the labels
 *  the selected tasks carry, with how many of them carry each. */
export function BulkLabelPanel({ mode, tasks, selected, onApply }) {
  const { map, inUse } = useLabelColors();
  const [q, setQ] = useState('');
  const picked = (tasks || []).filter((t) => selected.has(t.id));
  const known = mergeLabelLists(inUse, labelsInUse(tasks));
  const options = mode === 'remove' ? labelsInUse(picked) : known;
  const key = labelKey(q);
  const shown = options.filter((o) => !key || o.key.includes(key)).slice(0, 12);
  const creating = mode === 'add' && key && !known.some((o) => o.key === key);
  const take = (name) => { const n = canonicalLabel(name, map, known); if (n) onApply(n); };
  const n = selected.size;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ fontSize: 13, fontWeight: 700 }}>
        {mode === 'remove' ? 'Remove a Label from' : 'Add a Label to'} {n} {n === 1 ? 'Task' : 'Tasks'}
      </div>
      <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} aria-label="Label name"
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const exact = options.find((o) => o.key === key);
          if (exact) take(exact.name);
          else if (creating) take(q);
          else if (shown.length === 1) take(shown[0].name);
        }}
        placeholder={mode === 'remove' ? 'Search labels…' : 'Search or create a label…'}
        style={{ ...inputStyle, padding: '6px 9px', fontSize: 13 }} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 240, overflowY: 'auto' }}>
        {creating && (
          <button type="button" className="nx-menu-row" onClick={() => take(q)}
            style={{ ...btn('ghost'), justifyContent: 'flex-start', gap: 8, fontSize: 13 }}>
            Create <LabelPill name={q} size="sm" />
          </button>
        )}
        {shown.map((o) => (
          <button key={o.key} type="button" className="nx-menu-row" onClick={() => take(o.name)}
            style={{ ...btn('ghost'), justifyContent: 'flex-start', gap: 8, fontSize: 13 }}>
            <LabelPill name={o.name} size="sm" />
            {mode === 'remove' && <span style={{ marginLeft: 'auto', fontSize: 11, color: NX.faint }}>{o.count} of {n}</span>}
          </button>
        ))}
        {!creating && shown.length === 0 && (
          <div style={{ fontSize: 12, color: NX.faint, padding: '4px 2px' }}>
            {mode === 'remove' ? 'The selected tasks have no labels.' : 'No labels yet. Type a name to create one.'}
          </div>
        )}
      </div>
    </div>
  );
}
