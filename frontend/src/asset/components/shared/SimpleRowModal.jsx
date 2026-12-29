// Generic single-row Add/Edit modal shared by the two asset-record collections that live
// directly on the asset (not in the shared store) and use a loose [key, label, options?] tuple
// schema instead of a RECORD_TYPES config: Permits (dynamic columns, see permitColumns() in
// ../../lib/timelineFields.js) and the Development Timeline (fixed columns, see
// TIMELINE_FIELDS in the same file - status excluded, since status changes go through
// ../asset/TimelineStatusModal.jsx instead).
//
// Simpler than the generic RecordModal (used for RECORD_TYPES collections): no per-field type
// metadata beyond an optional select-options list, and textarea-like fields are detected by a
// label/key keyword heuristic rather than an explicit `type`.

import { useState } from 'react';
import { Modal } from './Modal.jsx';
import { DateField } from '../../../tasks/components.jsx';
import { isPermitDateKey, permitDay } from '../../lib/permits.js';

const isBlank = (v) => { const s = String(v ?? '').trim(); return !s || /^n\/?a$/i.test(s); };

/** Heuristic: fields whose key/label suggests free-text content get a full-width textarea. */
function isLongTextField(key) {
  return !isPermitDateKey(key) && /note|submittal|description|comment|scope|condition/i.test(key);
}

/**
 * @param title     e.g. "Permit row" or "Timeline row" - used for the "Add "/"Edit " modal heading
 * @param fields    [key, label, options?][] - the row's editable columns
 * @param row       existing row object when editing, null/undefined when adding
 * @param check     optional (values) => null | { field, text, action, onAction }: why this row may not
 *                  be saved as typed - said under `field` as it is typed, and Save waits for it
 * @param onSave    (values) => void
 * @param onDelete  () => void, or falsy/omitted to hide the Delete action (e.g. when adding)
 * @param onClose   () => void
 */
export function SimpleRowModal({ title, fields, row, check, onSave, onDelete, onClose }) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const cols = fields || [];
  const [values, setValues] = useState(() => {
    const initial = {};
    cols.forEach(([key]) => { initial[key] = row ? row[key] ?? '' : ''; });
    return initial;
  });
  const [initialValues] = useState(values);
  const dirty = JSON.stringify(values) !== JSON.stringify(initialValues);

  const stop = check ? check(values) : null;
  const save = () => { if (!stop) onSave(values); };

  const setField = (key, val) => setValues((prev) => ({ ...prev, [key]: val }));

  return (
    <Modal
      title={(row ? 'Edit ' : 'New ') + title}
      wide
      onClose={onClose}
      isDirty={dirty}
      onSave={stop ? undefined : save}
      footer={
        <>
          {row && onDelete && confirmDelete && (
            <span style={{ marginRight: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>Delete this row?</span>
              <button className="secondary-btn" onClick={() => setConfirmDelete(false)}>Keep</button>
              <button className="primary-btn" onClick={onDelete} style={{ backgroundColor: 'hsl(var(--color-red-solid))' }}>Delete</button>
            </span>
          )}
          {row && onDelete && !confirmDelete && (
            <button
              className="secondary-btn"
              onClick={() => setConfirmDelete(true)}
              style={{ marginRight: 'auto', color: 'hsl(var(--color-red))' }}
            >
              Delete
            </button>
          )}
          <button className="secondary-btn" onClick={onClose}>Cancel</button>
          <button className="primary-btn" onClick={save} disabled={!!stop}>Save</button>
        </>
      }
    >
      <div className="form-grid am-form">
        {cols.map(([key, label, options]) => (
          <div key={key} className={isLongTextField(key) ? 'form-group form-group-full' : 'form-group'}>
            <label>{label || key}</label>
            {options ? (
              <select className="form-input" value={values[key]} onChange={(e) => setField(key, e.target.value)}>
                <option value="">Select…</option>
                {options.map((opt) => (
                  <option key={opt} value={opt}>{opt}</option>
                ))}
              </select>
            ) : isPermitDateKey(key) && (permitDay(values[key]) || isBlank(values[key])) ? (
              // The Nexus date box; words that are not a day ("TBD") stay a typed field.
              <div className="form-input" role="group" aria-label={label || key} style={{ display: 'flex', alignItems: 'center' }}>
                <DateField value={permitDay(values[key])} onChange={(v) => setField(key, v || '')} title={label || key} style={{ flex: 1 }} />
              </div>
            ) : isLongTextField(key) ? (
              <textarea className="form-input" rows={3} value={values[key]} onChange={(e) => setField(key, e.target.value)} />
            ) : (
              <input type="text" className="form-input" value={values[key]} onChange={(e) => setField(key, e.target.value)} />
            )}
            {stop?.field === key && (
              <div role="alert" className="am-field-stop">
                {stop.text}{' '}
                {stop.onAction && <button type="button" className="pt-link" onClick={stop.onAction}>{stop.action}</button>}
              </div>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
