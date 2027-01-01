// Operations: Saved Views (Neil, 12/31/2026). A name for what the bar says now -
// the page, its filters, the properties and the period - put back in one click.
// Each person's own, in their profile (opsPrefs.js 'ops-views').
import { Bookmark, ChevronDown, Plus, Trash2 } from 'lucide-react';
import { PopoverPanel, control, usePopover } from '../components/accounting/reportControls';
import { dialog } from '../ui/dialog';

export const MAX_VIEWS = 40;
const same = (a, b) => a.sub === b.sub && a.name.toLowerCase() === b.name.toLowerCase();

/** The list with `view` on top; the same name on the same page is replaced. Null when the list is full: one is never dropped to make room. */
export const withView = (views, view) => {
  const rest = views.filter((v) => !same(v, view));
  return rest.length >= MAX_VIEWS ? null : [view, ...rest];
};

/** `views` the person may open, `pageName(sub)` what each page is called, `now()` the bar as it stands.
 *  `onChange(fn)` stores what `fn` makes of the saved list (useSavedViews): it answers null when `fn` did, and rejects when it did not land. */
export default function SavedViews({ views, pageName, now, onOpen, onChange }) {
  const [open, setOpen, ref] = usePopover();
  const change = async (fn) => {
    try {
      if (await onChange(fn) === null) dialog.alert(`You have ${MAX_VIEWS} saved views, the most there can be. Delete one you no longer use, then save this one.`, { title: 'Views Are Full' });
    } catch (err) {
      console.error('Operations: could not save the views', err);
      dialog.alert('Your views could not be saved. Check your connection and try again.', { title: 'Not Saved' });
    }
  };
  const save = async () => {
    setOpen(false);
    const bar = now();
    const name = String(await dialog.prompt('Keeps this page, its filters, the properties and the period. A name you already use on this page is replaced.',
      { title: 'Save This View', required: true, confirmText: 'Save View' }) || '').trim().slice(0, 60);
    if (name) await change((cur) => withView(cur, { id: `v${Date.now().toString(36)}`, name, ...bar }));
  };
  const remove = async (v) => {
    await change((cur) => cur.filter((x) => x.id !== v.id));
    dialog.undo(`${v.name} deleted.`, () => change((cur) => withView(cur, v)));
  };
  return (
    <div ref={ref} className="ops-views">
      <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        style={{ ...control, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
        <Bookmark size={14} aria-hidden="true" /> Views <ChevronDown size={13} aria-hidden="true" />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} role="dialog" aria-label="Saved Views" className="ops-views-panel">
        {!views.length && <p className="ops-note" style={{ margin: 0, padding: '6px 8px' }}>No saved views yet. Set the filters, then save them here.</p>}
        {views.map((v) => (
          <div key={v.id} className="ops-views-row">
            <button type="button" className="ops-views-open" onClick={() => { setOpen(false); onOpen(v); }}>
              <span>{v.name}</span><span className="ops-views-page">{pageName(v.sub)}</span>
            </button>
            <button type="button" className="ops-views-x" aria-label={`Delete ${v.name}`} title="Delete" onClick={() => remove(v)}><Trash2 size={14} aria-hidden="true" /></button>
          </div>
        ))}
        <button type="button" className="ops-views-open ops-views-save" onClick={save}><Plus size={14} aria-hidden="true" /> Save This View...</button>
      </PopoverPanel>
    </div>
  );
}
