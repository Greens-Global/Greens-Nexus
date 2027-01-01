import { useState } from 'react';
import { Modal } from './Modal.jsx';
import { FieldInput, requiredErrors } from './FieldInput.jsx';
import { RECORD_TYPES } from '../../lib/recordTypes.jsx';
import { COMMON_AREA_WORDS } from '../../lib/dataNormalization.js';
import { warrantyTermMonths } from '../../lib/warrantyTerm.js';
import { inferAssetKind } from '../../lib/vehicleFields.js';

/** Builds the initial form-state object for a record-type's field list: one entry per
 *  non-section field, seeded from `row` when editing or blank when adding. */
function useInitialFormState(fields, row) {
  const initial = {};
  fields.forEach((f) => {
    if (!f.sec) initial[f.k] = row ? row[f.k] ?? '' : '';
    // A vendor field keeps the picked vendor's id on a sibling key (One Vendor, 12/05/2026).
    if (f.idKey) initial[f.idKey] = row ? row[f.idKey] ?? '' : '';
  });
  return useState(initial);
}

/**
 * Generic Add/Edit modal for any RECORD_TYPES collection (maintenance, vservice, warranties,
 * inspections, documents, ahj, utilities, vendors, odometer, vdocs). Renders one FieldInput per
 * configured field in a 2-column grid, validates `req` fields on save, and offers a Remove
 * action (with an optional required-reason step) when editing an existing row.
 *
 * `active` is the asset (property/vehicle/equipment) this record belongs to - only used for the
 * maintenance multi-tenant Unit/Suite injection below.
 */
export function RecordModal({ coll, row, canDelete = true, requireReason = false, onSave, onDelete, onClose, active }) {
  const recordType = RECORD_TYPES[coll];

  // Multi-tenant support: when logging MAINTENANCE against a property that has named
  // tenant units/suites (active.tenantUnits), inject a synthetic "Unit / Suite" select field
  // right after Date and System/Area (i.e. as fields[2]), so each maintenance entry can be
  // attributed to a specific unit or left as a shared "Common Area / Whole Property" item.
  // This is NOT stored in the record-type config itself because it's conditional on the
  // specific property, not the collection in general - plain properties/vehicles/equipment
  // never see this field.
  const allFields =
    coll === 'maintenance' && active && (active.tenantUnits || []).length
      ? [
          recordType.fields[0],
          recordType.fields[1],
          {
            k: 'unit',
            label: 'Unit / Suite',
            type: 'select',
            // No unit IS the common area (the Common Areas filter), so that is what is saved.
            options: [{ v: '', l: COMMON_AREA_WORDS }, ...active.tenantUnits.map((u) => u.label)],
          },
          ...recordType.fields.slice(2),
        ]
      : recordType.fields;
  // A field that applies to some asset kinds only (`onlyFor`, e.g. the vehicle-only Next
  // Service Odometer on a service record) is not offered on the others.
  const fields = allFields.filter((f) => !f.onlyFor || f.onlyFor.includes(inferAssetKind(active)));

  const [values, setValues] = useInitialFormState(fields, row);
  const [initialValues] = useState(values);
  const dirty = JSON.stringify(values) !== JSON.stringify(initialValues);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removeReason, setRemoveReason] = useState('');
  const isWarranty = coll === 'warranties';

  const handleChange = (key, val) =>
    setValues((prev) => {
      const next = { ...prev, [key]: val };
      // Warranties auto-derive their term length from start/expiration whenever either changes.
      if (isWarranty && (key === 'startDate' || key === 'expiration')) {
        next.termMonths = warrantyTermMonths(next.startDate, next.expiration);
      }
      return next;
    });

  const [errors, setErrors] = useState({});
  // Files still uploading: saving now would keep the record without them.
  const [busy, setBusy] = useState({});
  const uploading = Object.values(busy).some(Boolean);
  const [removeError, setRemoveError] = useState('');
  const missing = Object.keys(errors).length;
  const handleSave = () => {
    if (uploading) return;
    const next = requiredErrors(fields, values);
    setErrors(next);
    if (Object.keys(next).length) return;
    onSave(isWarranty ? { ...values, termMonths: warrantyTermMonths(values.startDate, values.expiration) } : values);
  };

  const footer = confirmingRemove ? (
    <>
      <button
        className="secondary-btn"
        onClick={() => {
          setConfirmingRemove(false);
          setRemoveReason('');
        }}
      >
        Cancel
      </button>
      <button
        className="primary-btn"
        onClick={() => {
          if (requireReason && !removeReason.trim()) {
            setRemoveError('A reason is required.');
            return;
          }
          onDelete(removeReason.trim());
        }}
        style={{ backgroundColor: 'hsl(var(--color-red-solid))', borderColor: 'hsl(var(--color-red-solid))' }}
      >
        Confirm Remove
      </button>
    </>
  ) : (
    <>
      {row && canDelete && (
        <button
          className="secondary-btn"
          onClick={() => {
            setConfirmingRemove(true);
          }}
          style={{ marginRight: 'auto', color: 'hsl(var(--color-red))' }}
        >
          Remove
        </button>
      )}
      {missing > 0 && (
        <span role="status" style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-red))', marginRight: row && canDelete ? undefined : 'auto' }}>
          {missing} required {missing === 1 ? 'field' : 'fields'} missing
        </span>
      )}
      <button className="secondary-btn" onClick={onClose}>
        Cancel
      </button>
      <button className="primary-btn" onClick={handleSave} disabled={uploading}>
        {uploading ? 'Uploading…' : 'Save'}
      </button>
    </>
  );

  return (
    <Modal title={(row ? 'Edit ' : 'Add ') + recordType.title} onClose={onClose} footer={footer}
      isDirty={(dirty || uploading) && !confirmingRemove} onSave={uploading ? undefined : handleSave}>
      {confirmingRemove && (
        <div
          style={{
            marginBottom: 14,
            paddingBottom: 14,
            borderBottom: '1px solid var(--border-color)',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-red))', marginBottom: requireReason ? 8 : 0 }}>
            Remove this {recordType.title.toLowerCase()}?{requireReason ? '' : ' It leaves the record for good.'}
          </div>
          {requireReason && (
            <>
              <label htmlFor="record-remove-reason" style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)', display: 'block', marginBottom: 6 }}>
                Reason for removing this {recordType.title.toLowerCase()} <span style={{ color: 'hsl(var(--color-red))' }}>*</span>
              </label>
              <textarea
                id="record-remove-reason"
                className="form-input"
                rows={2}
                autoFocus
                value={removeReason}
                onChange={(e) => { setRemoveReason(e.target.value); if (removeError) setRemoveError(''); }}
                placeholder={`Why is this ${recordType.title.toLowerCase()} being removed?`}
                aria-invalid={removeError ? true : undefined}
                style={{ fontSize: 13, ...(removeError ? { borderColor: 'hsl(var(--color-red))' } : {}) }}
              />
              {removeError && <div role="alert" style={{ fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-red))', marginTop: 4 }}>{removeError}</div>}
            </>
          )}
        </div>
      )}
      <div className="form-grid am-form">
        {fields.map((f) => (
          <FieldInput
            key={f.k}
            f={f}
            value={isWarranty && f.k === 'termMonths' ? warrantyTermMonths(values.startDate, values.expiration) : values[f.k]}
            onChange={(k, v) => { handleChange(k, v); if (errors[k]) setErrors((e) => { const n = { ...e }; delete n[k]; return n; }); }}
            error={errors[f.k]}
            propertyId={active?.id || ''}
            onBusy={(k, on) => setBusy((b) => ({ ...b, [k]: on }))}
            idValue={f.idKey ? values[f.idKey] : ''}
          />
        ))}
      </div>
    </Modal>
  );
}
