// One entry, changed in the place it is read (Neil, 12/22/2026: "Set up a way
// to edit all actions in performance"): a pencil on the row, the same boxes it
// was written in, Save and Cancel. Action items, talking points, progress
// updates and wins all use these two, so they all change the same way.
import { Pencil, X } from 'lucide-react';
import LoadingButton from '../ui/LoadingButton';

const ICON = { width: 32, height: 32, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 };

export function RowButtons({ what, onEdit, onRemove }) {
  return (
    <span style={{ display: 'inline-flex', gap: 2, flexShrink: 0 }}>
      {onEdit && <button type="button" className="nx-perf-icon-btn" style={ICON} aria-label={`Edit ${what}`} title="Edit" onClick={onEdit}><Pencil size={14} /></button>}
      {onRemove && <button type="button" className="nx-perf-icon-btn" style={ICON} aria-label={`Remove ${what}`} title="Remove" onClick={onRemove}><X size={15} /></button>}
    </span>
  );
}

// `onSave` resolves once it is saved and rejects when it was not - the caller
// says why, and the boxes stay as they were typed.
export function EditLine({ label, disabled = false, onSave, onClose, children }) {
  const save = async () => { if (disabled) return false; await onSave(); return onClose; };
  return (
    <form aria-label={label} onSubmit={(e) => { e.preventDefault(); save().then((f) => typeof f === 'function' && f()).catch(() => {}); }}
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '4px 0 8px', minWidth: 0, flex: 1 }}>
      {children}
      <div style={{ display: 'flex', gap: 8 }}>
        <LoadingButton type="button" onClick={save} busyLabel="Saving…" doneLabel="Saved" disabled={disabled}>Save</LoadingButton>
        <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
