// "Add Asset" - one screen (Oct 2026): pick the class, give the asset a name and an
// address, choose its type and stage, Create. Everything else is filled on the
// asset itself (the Overview's Data Gaps card lists what is still empty), so the
// old two-step wizard with the full forty-field form is gone. Linking a new
// property under another one is behind "Advanced".
//
// `mode="import"` (the portfolio's "Import From a Spreadsheet") is the bulk CSV
// path: the class picker, the template download and the file picker, no form,
// then a preview of every row (its Company matched, problems named) before
// anything is created.
//
// Editing an existing asset no longer goes through this modal - the spec sheet
// and the Overview edit in place.
//
// Company (Neil, 11/03/2026): every asset belongs to a company, so it is asked
// here as one short field - the companies this person may assign, the only one
// preselected; the server checks it on the row save.

import { useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Modal } from '../shared/Modal.jsx';
import { FieldInput, requiredErrors } from '../shared/FieldInput.jsx';
import { pushToast } from '../shared/ToastHost.jsx';
import { PROPERTY_WIZARD_FIELDS, ASSET_TYPE_OPTIONS, DEV_STAGE_OPTIONS } from '../../lib/propertyFields.js';
import { VEHICLE_FIELDS, EQUIPMENT_FIELDS, ASSET_SCHEMAS, inferAssetKind, buildAssetSnapshot } from '../../lib/vehicleFields.js';
import { nexusCsvEsc, nexusCsvParse } from '../../lib/csvExport.js';
import { readImportRows, COMPANY_COLUMN } from '../../lib/assetImport.js';
import { splitAddress } from '../../lib/dataNormalization.js';
import { AssetMapLinkField } from './AssetMapLinkField.jsx';
import { api } from '../../../api.js';

// Full ASSET_SCHEMAS lookup including the property wizard schema - vehicleFields.js's
// ASSET_SCHEMAS only covers vehicle/equipment since property has no single "the" schema outside
// this wizard (PT is a different, grouped shape used for display/inline-edit elsewhere).
const WIZARD_SCHEMAS = { ...ASSET_SCHEMAS, property: PROPERTY_WIZARD_FIELDS };

const ASSET_CLASSES = [
  ['property', 'Property / Real Estate'],
  ['vehicle', 'Vehicle'],
  ['equipment', 'Heavy Equipment'],
];

// The type list is filtered by class: a property is never a Vehicle or Heavy Equipment.
const PROPERTY_TYPES = ASSET_TYPE_OPTIONS.filter((t) => t !== 'Vehicle' && t !== 'Heavy Equipment');

// The fields asked on the one screen, per class. The address is ONE field here
// ("Street, City, ST ZIP"); splitAddress peels the tail into city / state / zip.
// Google Maps comes first (Neil, 12/02/2026: "google maps should be the main
// driver here"): the link places the asset and fills the address / home base,
// which can still be typed instead. A property needs one or the other.
const MAP_LINK = { k: 'mapUrl', label: 'Google Maps Link', type: 'maplink', full: true };
const FROM_LINK = 'Filled in from the Google Maps link, or type it';
const CREATE_FIELDS = {
  property: [
    { k: 'name', label: 'Name', req: true, full: true },
    MAP_LINK,
    { k: 'address', label: 'Address', req: true, full: true, placeholder: `${FROM_LINK} - Street, City, ST ZIP` },
    { k: 'assetType', label: 'Asset Type', type: 'select', options: PROPERTY_TYPES },
    { k: 'devStage', label: 'Development Stage', type: 'select', options: DEV_STAGE_OPTIONS },
  ],
  vehicle: [
    { k: 'name', label: 'Asset Name / Unit #', req: true, full: true },
    { k: 'make', label: 'Make' },
    { k: 'model', label: 'Model' },
    MAP_LINK,
    { k: 'address', label: 'Home Base / Location', full: true, placeholder: FROM_LINK },
  ],
  equipment: [
    { k: 'name', label: 'Asset Name / Unit #', req: true, full: true },
    { k: 'make', label: 'Make' },
    { k: 'model', label: 'Model' },
    MAP_LINK,
    { k: 'address', label: 'Home Base / Location', full: true, placeholder: FROM_LINK },
  ],
};

// A group's name: type weight, no uppercase eyebrow (Neil, 11/17/2026).
const SECTION_LABEL_STYLE = { fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' };

/**
 * @param draft        staged values when RE-opening the add screen, e.g. after backing out
 *                     of the paired Item Management popup for a Heavy Equipment asset -
 *                     seeds the class + field values.
 * @param properties   the full asset list (used for the parent-link picker)
 * @param mode         'add' (default) or 'import' (CSV bulk import only)
 * @param onSave       (payload, addressChangeReason?, linkInfo?, meta?) => void - meta.guided is
 *                     true only for the single-asset create, not the CSV bulk-import loop
 * @param onClose      () => void
 */
export function AddAssetModal({ draft, properties, mode = 'add', onSave, onClose, companies = [] }) {
  const importing = mode === 'import';
  const [kind, setKind] = useState(() => draft?.kind || inferAssetKind(draft) || 'property');
  const importInputRef = useRef(null);

  const schema = WIZARD_SCHEMAS[kind] || PROPERTY_WIZARD_FIELDS;
  const isNonPropertyAsset = kind !== 'property';
  const assignable = (companies || []).filter((c) => c.assignable);
  const companyField = { k: 'companyId', label: 'Company', type: 'select', req: assignable.length > 0,
    options: assignable.map((c) => ({ v: c.id, l: c.name })) };
  const [values, setValues] = useState(() => {
    const initial = { image: draft?.image || '', companyId: draft?.companyId || '' };
    PROPERTY_WIZARD_FIELDS.concat(VEHICLE_FIELDS, EQUIPMENT_FIELDS).forEach((f) => {
      if (!f.sec) initial[f.k] = draft ? draft[f.k] ?? '' : '';
    });
    return initial;
  });
  // A property's address is required only while no Google Maps link places it.
  const createFields = [...(CREATE_FIELDS[kind] || CREATE_FIELDS.property), companyField]
    .map((f) => (f.k === 'address' && f.req ? { ...f, req: !String(values.mapUrl || '').trim() } : f));
  const otherProperties = (properties || []).filter((p) => inferAssetKind(p) === 'property');

  // (The form values - across every schema's keys at once, so switching the class
  // before saving does not drop what was typed under another class - are above.)
  const [initialValues] = useState(values);
  const [errors, setErrors] = useState({});
  const [advanced, setAdvanced] = useState(!!draft?.parentId);
  const [linkTargetId, setLinkTargetId] = useState(draft?.parentId || '');
  const [linkRole, setLinkRole] = useState('secondary');
  const linkTargetName = otherProperties.find((p) => p.id === linkTargetId)?.name || '';

  const setField = (key, val) => {
    setValues((prev) => ({ ...prev, [key]: val }));
    if (errors[key]) setErrors((e) => { const n = { ...e }; delete n[key]; return n; });
  };

  const dirty = !importing && (JSON.stringify(values) !== JSON.stringify(initialValues) || linkTargetId !== (draft?.parentId || ''));

  // The one company this person may assign is the answer until they pick another.
  const companyValue = values.companyId || (assignable.length === 1 ? assignable[0].id : '');

  const save = () => {
    const next = requiredErrors(createFields, { ...values, companyId: companyValue });
    if (next.address) next.address = 'Paste the Google Maps link above, or type the address.';
    setErrors(next);
    if (Object.keys(next).length) return;

    const payload = { image: values.image, kind, companyId: companyValue };
    schema.forEach((f) => { if (!f.sec) payload[f.k] = values[f.k] ?? ''; });
    if (isNonPropertyAsset) payload.assetType = kind === 'vehicle' ? 'Vehicle' : 'Heavy Equipment';
    // Started from Accounting > Entities: the new property is already that entity's (lib/startNew.js).
    if (!isNonPropertyAsset && draft?.entityCode) payload.entityCode = String(draft.entityCode);
    // The detail view reads any KEYLESS field only from asset.snapshot, so every
    // class gets one (empty fields included) - mirrors App.jsx saveDetail.
    const row = kind === 'property' ? splitAddress(payload) : payload;
    row.snapshot = buildAssetSnapshot(schema, { ...values, address: row.address, city: row.city, state: row.state, zip: row.zip, county: row.county });

    // Link info only means something for a brand-new PROPERTY (vehicles and equipment
    // never link; existing assets manage links through ParcelManager).
    const linkInfo = isNonPropertyAsset ? undefined : linkTargetId ? { targetId: linkTargetId, role: linkRole } : { role: 'none' };
    onSave(row, undefined, linkInfo, { guided: true });
  };

  // ---- CSV bulk import (mode="import") ----------------------------------------------------
  // The file is read into a preview first (lib/assetImport.js): every row with
  // its Company matched, the rows with a problem named and left out. Import
  // creates the rest - each one through the per-row save, so the server still
  // checks its company.

  const [preview, setPreview] = useState(null);

  // Each row's Google Maps link is read through the same route as the form,
  // one at a time, before anything is imported: the full link is what is kept
  // (the server reads it again on the save), an empty address takes the one
  // the link names, and a link that cannot be read is that row's problem.
  const [linkChecks, setLinkChecks] = useState({});
  const checkRun = useRef(0);
  const checkLinks = async (items) => {
    const run = ++checkRun.current;
    const withLink = items.filter((it) => String(it.values.mapUrl || '').trim());
    setLinkChecks(Object.fromEntries(withLink.map((it) => [it.line, { state: 'checking' }])));
    for (const it of withLink) {
      let result;
      try {
        const r = await api.resolveAssetLink(String(it.values.mapUrl).trim());
        result = { state: 'ok', url: r.url || String(it.values.mapUrl).trim(), address: r.address || '' };
      } catch (err) {
        result = { state: 'bad', why: err?.message || 'Could not read that link.' };
      }
      if (run !== checkRun.current) return;           // another file was picked meanwhile
      setLinkChecks((c) => ({ ...c, [it.line]: result }));
    }
  };

  const downloadTemplate = () => {
    const fields = schema.filter((f) => !f.sec);
    const csv = [...fields.map((f) => f.label), COMPANY_COLUMN].map(nexusCsvEsc).join(',') + '\r\n';
    // Leading BOM so Excel opens the template as UTF-8 instead of guessing a legacy codepage.
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nexus-${kind}-template.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const readCsv = (e) => {
    const input = e.target;
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      input.value = '';
      try {
        const rows = nexusCsvParse(String(reader.result || ''));
        if (rows.length < 2) {
          pushToast?.('No data rows found. Put one asset per row under the header line.', 'bad');
          return;
        }
        setPreview({ fileName: file.name, kind, rows });
        checkLinks(readImportRows(rows, schema.filter((f) => !f.sec), companies).items);
      } catch {
        pushToast?.('Could not read that file. Use the downloaded template and keep the header row.', 'bad');
      }
    };
    reader.readAsText(file);
  };

  // Matched at render time, not when the file was read, so a company list that
  // finished loading after the file was picked still names its rows.
  const previewFields = preview ? (WIZARD_SCHEMAS[preview.kind] || PROPERTY_WIZARD_FIELDS) : null;
  const previewItems = (preview ? readImportRows(preview.rows, previewFields.filter((f) => !f.sec), companies).items : [])
    .map((it) => {
      const check = linkChecks[it.line];
      if (check?.state === 'bad') return { ...it, problems: [...it.problems, { label: 'Google Maps Link', hint: check.why }] };
      if (check?.state === 'ok') {
        const values = { ...it.values, mapUrl: check.url };
        if (!String(values.address || '').trim() && check.address) values.address = check.address;
        return { ...it, values };
      }
      return { ...it, checking: check?.state === 'checking' };
    });
  const checkingLinks = previewItems.some((it) => it.checking);

  const importPreview = () => {
    if (!preview || checkingLinks) return;
    const ready = previewItems.filter((it) => !it.problems.length);
    ready.forEach((it) => {
      const payload = { image: '', ...it.values, kind: preview.kind };
      // Blank = no company: the key is left off, never sent as a clear.
      if (it.companyId) payload.companyId = it.companyId;
      if (preview.kind !== 'property') payload.assetType = preview.kind === 'vehicle' ? 'Vehicle' : 'Heavy Equipment';
      payload.snapshot = buildAssetSnapshot(previewFields, it.values);
      onSave(preview.kind === 'property' ? splitAddress(payload) : payload, undefined, undefined);
    });
    const left = previewItems.length - ready.length;
    pushToast?.(
      `${ready.length} asset${ready.length === 1 ? '' : 's'} imported` +
      (left ? `, ${left} row${left === 1 ? '' : 's'} with a problem left out` : '') + '.', 'ok'
    );
    onClose();
  };

  // ---- render -----------------------------------------------------------------------------

  const classPicker = (
    <div style={{ marginBottom: 18 }}>
      <div style={{ ...SECTION_LABEL_STYLE, marginBottom: 10 }}>Asset Class</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {ASSET_CLASSES.map(([classKey, label]) => {
          const active = kind === classKey;
          return (
            <button
              key={classKey}
              type="button"
              onClick={() => setKind(classKey)}
              aria-pressed={active}
              style={{
                flex: '1 1 150px',
                padding: '10px 12px',
                borderRadius: 10,
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 700,
                fontFamily: 'inherit',
                border: `1.5px solid ${active ? 'var(--pine)' : 'var(--border-color)'}`,
                backgroundColor: active ? 'var(--bg-secondary)' : 'var(--bg-card)',
                color: active ? 'var(--pine)' : 'var(--text-secondary)',
              }}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );

  if (importing && preview) {
    const ready = previewItems.filter((it) => !it.problems.length).length;
    const nameOf = (id) => (companies || []).find((c) => c.id === id)?.name || '';
    return (
      <Modal
        title="Import From a Spreadsheet"
        onClose={onClose}
        footer={
          <>
            <button className="secondary-btn" onClick={() => setPreview(null)}>Choose Another File</button>
            <button className="primary-btn" onClick={importPreview} disabled={!ready || checkingLinks}>
              {checkingLinks ? 'Checking Google Maps Links' : `Import ${ready} Asset${ready === 1 ? '' : 's'}`}
            </button>
          </>
        }
      >
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.55, marginBottom: 12 }}>
          {preview.fileName ? <strong style={{ color: 'var(--text-primary)' }}>{preview.fileName}</strong> : null}
          {preview.fileName ? ' - ' : ''}
          {ready} of {previewItems.length} row{previewItems.length === 1 ? '' : 's'} ready.
          {ready < previewItems.length ? ' Rows with a problem are left out - fix them in the file and import it again.' : ''}
          {' '}A blank Company leaves the asset under Needs a Company.
        </div>
        <div className="nx-fill" style={{ overflow: 'auto', border: '1px solid var(--border-color)', borderRadius: 10 }}>
          <table data-testid="asset-import-preview" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--text-secondary)' }}>
                <th style={{ padding: '8px 10px' }}>Row</th>
                <th style={{ padding: '8px 10px' }}>Name</th>
                <th style={{ padding: '8px 10px' }}>Company</th>
                <th style={{ padding: '8px 10px' }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {previewItems.map((it) => (
                <tr key={it.line} data-line={it.line} style={{ borderTop: '1px solid var(--border-color)', verticalAlign: 'top' }}>
                  <td style={{ padding: '8px 10px', color: 'var(--text-secondary)' }}>{it.line}</td>
                  <td style={{ padding: '8px 10px' }}>{it.name || '-'}</td>
                  <td style={{ padding: '8px 10px' }}>{it.companyId ? nameOf(it.companyId) : (it.companyText || <span style={{ color: 'var(--text-secondary)' }}>No Company</span>)}</td>
                  <td style={{ padding: '8px 10px' }}>
                    {it.problems.length ? it.problems.map((pr) => (
                      <div key={pr.label} style={{ marginBottom: 4 }}>
                        <div style={{ fontWeight: 700, color: 'hsl(var(--color-red))' }}>{pr.label}</div>
                        <div style={{ color: 'var(--text-secondary)' }}>{pr.hint}</div>
                      </div>
                    )) : it.checking ? <span style={{ color: 'var(--text-secondary)' }}>Checking the Google Maps link</span>
                      : <span style={{ fontWeight: 600, color: 'var(--pine)' }}>Ready</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Modal>
    );
  }

  if (importing) {
    return (
      <Modal
        title="Import From a Spreadsheet"
        onClose={onClose}
        footer={<button className="secondary-btn" onClick={onClose}>Close</button>}
      >
        {classPicker}
        <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.55, marginBottom: 14 }}>
          Download the template for this asset class, fill one row per asset, then import it. The Company column takes a company's name or id; leave it blank to set it later. The Google Maps Link column places each asset exactly and fills a blank address - every link is checked. You see every row before anything is saved.
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="secondary-btn" onClick={downloadTemplate}>Download CSV Template</button>
          <button type="button" className="primary-btn" onClick={() => importInputRef.current && importInputRef.current.click()}>Import CSV</button>
          <input ref={importInputRef} type="file" accept=".csv,text/csv" onChange={readCsv} style={{ display: 'none' }} data-testid="asset-import-file" />
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={`New ${({ vehicle: 'Vehicle', equipment: 'Heavy Equipment' })[kind] || 'Property'}`}
      onClose={onClose}
      isDirty={dirty}
      onSave={save}
      footer={
        <>
          <button className="secondary-btn" onClick={onClose}>Cancel</button>
          <button className="primary-btn" onClick={save}>Create {({ vehicle: 'Vehicle', equipment: 'Equipment' })[kind] || 'Property'}</button>
        </>
      }
    >
      {classPicker}

      <div className="form-grid am-form">
        {createFields.map((f) => (f.type === 'maplink' ? (
          <div key={f.k} className="form-group form-group-full">
            <label>{f.label}</label>
            <AssetMapLinkField link={values.mapUrl} searchFor={values.address} what={isNonPropertyAsset ? 'home base' : 'property'}
              currentAddress={values.address}
              onLink={(link, point) => {
                setField('mapUrl', link);
                if (!String(values.name || '').trim() && point.placeName) setField('name', point.placeName);
                if (errors.address) setErrors((e) => { const n = { ...e }; delete n.address; return n; });
              }}
              onUseAddress={(address) => setField('address', address)}
              onClear={() => setField('mapUrl', '')} />
          </div>
        ) : (
          <FieldInput key={f.k} f={f} value={f.k === 'companyId' ? companyValue : values[f.k]} error={errors[f.k]} onChange={setField} />
        )))}
      </div>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 10, lineHeight: 1.5 }}>
        Everything else - ownership, size, financials, insurance, photos - is filled on the asset. Its Overview lists what is still empty.
      </div>

      {!isNonPropertyAsset && (
        <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-color)' }}>
          <button
            type="button"
            onClick={() => setAdvanced((a) => !a)}
            aria-expanded={advanced}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', ...SECTION_LABEL_STYLE }}
          >
            {advanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Advanced
            <span style={{ fontWeight: 400, color: 'var(--text-secondary)' }}>- link this property to another</span>
          </button>
          {advanced && (
            <div className="am-form" style={{ marginTop: 12 }}>
              <div className="form-group">
                <label htmlFor="add-asset-link">Link This Property to Another</label>
                <select id="add-asset-link" className="form-input" value={linkTargetId} onChange={(e) => setLinkTargetId(e.target.value)}>
                  <option value="">- Standalone (not linked) -</option>
                  {otherProperties.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>
              {linkTargetId && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>Make this property the…</div>
                  <div role="radiogroup" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    {[
                      ['secondary', 'Secondary', `linked under "${linkTargetName}"`],
                      ['primary', 'Primary', `"${linkTargetName}" links under this`],
                    ].map(([roleKey, label, desc]) => {
                      const active = linkRole === roleKey;
                      const accentColor = roleKey === 'primary' ? 'var(--pine)' : 'hsl(var(--color-purple))';
                      return (
                        <button
                          key={roleKey}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => setLinkRole(roleKey)}
                          style={{
                            flex: '1 1 200px',
                            textAlign: 'left',
                            padding: '11px 13px',
                            borderRadius: 10,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                            border: `1.5px solid ${active ? accentColor : 'var(--border-color)'}`,
                            backgroundColor: active ? (roleKey === 'primary' ? 'var(--bg-secondary)' : 'hsla(var(--color-purple), 0.08)') : 'var(--bg-card)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                            <span style={{ width: 15, height: 15, borderRadius: '50%', border: `2px solid ${active ? accentColor : 'var(--border-color)'}`, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                              {active && <span style={{ width: 7, height: 7, borderRadius: '50%', backgroundColor: accentColor }} />}
                            </span>
                            <span style={{ fontSize: 13, fontWeight: 700, color: active ? accentColor : 'var(--text-primary)' }}>{label}</span>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, marginLeft: 22 }}>{desc}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
