// Writing spec-sheet fields back to an asset's row (01/01/2027, moved out of App.jsx): the
// Details form and Flagged for Review's Push Fix save through the same rules, so a field lands
// in the same place whichever one wrote it.
import { PT } from './propertyFields.js';
import { ASSET_SCHEMAS, inferAssetKind } from './vehicleFields.js';
import { normLabel, snapMap, toNumber } from './format.js';
import { companyIdOf, companyName } from './companies.js';
import { egnyteFolderOf, normalizeEgnyteFolder } from './egnyteFolder.js';
import { facilityIdOf, facilityName, joinIds, siteIdsOf, siteNames, splitIds } from './places.js';

// Fields kept as ids on the asset's row, never as snapshot values.
const ROW_ONLY = new Set(['company', 'egnyte', 'facility', 'worksites']);
const SIZES = ['acreage', 'nrsf', 'gsf'];

/** Only the entries of `draft` that differ from what the editor opened on. The server copy keeps
 *  refreshing under an open form, so sending an untouched field would put a colleague's newer
 *  value back to what it was. No `base` = the whole draft was meant. */
export function touchedOnly(draft, base) {
  if (!base) return draft;
  return Object.fromEntries(Object.entries(draft).filter(([k, v]) => String(base[k] ?? '') !== String(v ?? '')));
}

/** What a field holds now: `snap` is the asset's snapshot as a normLabel() map. */
export function storedValue(asset, field, snap) {
  const v = snap[normLabel(field.label)];
  if (field.type === 'stage') return asset.devStage || v || '';
  // A building size is the words typed for it: the number kept beside them was once every
  // digit run together, and showing that here would save it over the words.
  if ((field.key === 'nrsf' || field.key === 'gsf') && v !== undefined && String(v).trim() !== '') return String(v);
  // A bare 0 on the row is the default of a field nobody typed (a tax of 0 hid the 38,601 on
  // file): the words on file win over it, and with none the field is empty.
  if (field.key && asset[field.key] === 0) return v !== undefined ? v : '';
  if (field.key && asset[field.key] != null && String(asset[field.key]).trim() !== '') return String(asset[field.key]);
  return v !== undefined && v !== '' ? v : '';
}

/**
 * An asset with a draft (keyed by field LABEL) written on it: { row, changes }.
 *   - Properties: rebuild the full `snapshot` from PT + the draft, and mirror any field with
 *     a `key` onto the top-level record too (acreage/nrsf/gsf are coerced to numbers).
 *   - Vehicles/equipment: patch matching labels directly in the existing flat `snapshot`,
 *     mirroring onto the top-level record via each schema field's `k`.
 */
export function applyDetail(asset, draft, { companies = [], places = null } = {}) {
  const existing = snapMap(asset);
  const kind = inferAssetKind(asset);
  const flat = {};
  const changes = [];
  let snapshot;

  // Company (11/03/2026): an id on the row, never a snapshot value; the log
  // names the companies. The server checks the change on the row save.
  if ('Company' in draft) {
    const from = companyIdOf(asset);
    const to = String(draft.Company || '').trim();
    if (from !== to) {
      flat.companyId = to;
      changes.push({ field: 'Company', from: companyName(companies, from), to: companyName(companies, to) });
    }
  }

  // Egnyte Folder (11/03/2026): the pinned path on the row, never a snapshot
  // value, stored as the server normalizes it; the server checks the change.
  if ('Egnyte Folder' in draft) {
    const from = egnyteFolderOf(asset);
    const to = normalizeEgnyteFolder(draft['Egnyte Folder']);
    if (from !== to) {
      flat.egnyteFolder = to;
      changes.push({ field: 'Egnyte Folder', from, to });
    }
  }

  // One Place (12/05/2026): the Cubby facility and the work sites are ids on
  // the row, never snapshot values; the log names them. The server checks
  // the change on the row save (one facility, one work site = one property).
  if ('Cubby Facility' in draft) {
    const from = facilityIdOf(asset);
    const to = String(draft['Cubby Facility'] || '').trim();
    if (from !== to) {
      flat.cubbyFacilityId = to;
      changes.push({ field: 'Cubby Facility', from: facilityName(places, from), to: facilityName(places, to) });
    }
  }
  if ('Work Sites' in draft) {
    const from = siteIdsOf(asset);
    const to = splitIds(draft['Work Sites']);
    if (joinIds(from) !== joinIds(to)) {
      flat.workSiteIds = to;
      changes.push({ field: 'Work Sites', from: siteNames(places, from), to: siteNames(places, to) });
    }
  }

  if (kind === 'property') {
    snapshot = PT.map((group) => ({
      group: group.group,
      fields: group.fields.filter((f) => !ROW_ONLY.has(f.type)).map((f) => {
        const hasDraftValue = f.label in draft;
        let value = hasDraftValue ? draft[f.label]
          : existing[normLabel(f.label)] !== undefined ? existing[normLabel(f.label)]
          : f.key && asset[f.key] != null ? String(asset[f.key]) : '';
        if (f.type === 'stage' && !hasDraftValue) value = asset.devStage || value;
        if (hasDraftValue) {
          const old = storedValue(asset, f, existing);
          if (String(old) !== String(value)) changes.push({ field: f.label, from: old, to: value });
          if (f.key) flat[f.key] = SIZES.includes(f.key) ? toNumber(value) : value;
        }
        return { label: f.label, value: value == null ? '' : value };
      }),
    }));
    if ('Development Stage' in draft) flat.devStage = draft['Development Stage'];
  } else {
    const schema = ASSET_SCHEMAS[kind] || [];
    const labelToKey = {};
    schema.forEach((f) => { if (f.k && f.label) labelToKey[normLabel(f.label)] = f.k; });
    snapshot = (asset.snapshot || []).map((group) => ({
      ...group,
      fields: (group.fields || []).map((f) => {
        if (!(f.label in draft)) return f;
        const value = draft[f.label];
        if (String(f.value) !== String(value)) changes.push({ field: f.label, from: f.value, to: value });
        const key = labelToKey[normLabel(f.label)];
        if (key) flat[key] = value;
        return { ...f, value };
      }),
    }));
    // A vehicle or machine whose snapshot predates the Google Maps Link row
    // (12/02/2026): the row goes in right above its home base.
    const LINK = 'Google Maps Link';
    if (LINK in draft && !snapshot.some((g) => (g.fields || []).some((f) => f.label === LINK))) {
      const value = String(draft[LINK] || '');
      if (value !== String(asset.mapUrl || '')) changes.push({ field: LINK, from: asset.mapUrl || '', to: value });
      flat.mapUrl = value;
      const gi = Math.max(0, snapshot.findIndex((g) => (g.fields || []).some((f) => f.label === 'Home Base / Location')));
      if (snapshot[gi]) {
        const fields = [...(snapshot[gi].fields || [])];
        fields.splice(Math.max(0, fields.findIndex((f) => f.label === 'Home Base / Location')), 0, { label: LINK, value });
        snapshot[gi] = { ...snapshot[gi], fields };
      } else {
        snapshot.push({ group: 'Details', fields: [{ label: LINK, value }] });
      }
    }
  }
  return { row: { ...asset, ...flat, snapshot }, changes };
}

/** The field a flag names, wherever it is kept: a flag's group is the section it was read under
 *  ("Parcel Information" on an assembled parcel), which is not always where it is stored. */
function flaggedField(asset, label) {
  const want = normLabel(label);
  if (inferAssetKind(asset) === 'property') {
    for (const g of PT) for (const f of g.fields) if (!ROW_ONLY.has(f.type) && normLabel(f.label) === want) return f;
  }
  for (const g of asset.snapshot || []) for (const f of g.fields || []) if (normLabel(f.label) === want) return { label: f.label, own: true };
  return null;
}

/** A flagged field's value now, '' when it has none. */
export function flaggedValue(asset, label) {
  const f = flaggedField(asset, label);
  return f ? String(storedValue(asset, f, snapMap(asset)) ?? '') : '';
}

/** Push Fix: { row, changes }, or null when the asset has no such field to write. */
export function fixField(asset, label, value) {
  const f = flaggedField(asset, label);
  if (!f) return null;
  if (!f.own || inferAssetKind(asset) !== 'property') return applyDetail(asset, { [f.label]: value });
  // An older field the current layout no longer lists: its snapshot value is all there is.
  const from = String(storedValue(asset, f, snapMap(asset)) ?? '');
  const snapshot = asset.snapshot.map((g) => ({ ...g, fields: (g.fields || []).map((x) => (normLabel(x.label) === normLabel(label) ? { ...x, value } : x)) }));
  return { row: { ...asset, snapshot }, changes: from === String(value) ? [] : [{ field: f.label, from, to: value }] };
}
