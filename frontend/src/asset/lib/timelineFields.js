// Field schema for the "Development Timeline" tab - a fixed set of columns (unlike Permits,
// whose fields are whatever keys exist on the rows; see permitColumns()).
//
// Shape: [key, label, options?] - what SimpleRowModal expects for its `fields`.
//
// NOTE for App.jsx integration: App.jsx currently defines its OWN local TIMELINE_FIELDS (a
// simplified 4-column phase/status/statusDate/notes version) instead of importing this one. This
// file's TIMELINE_FIELDS is the ground-truth schema extracted from the original app (8 columns:
// phase, permit, agency, whenRequired, submittals, reviewTime, notes, status) - App.jsx's local
// copy should be replaced with an import from here to match original behavior.

import { inPermitOrder } from './permits.js';

export const TIMELINE_STATUS_OPTIONS = ['Complete', 'Pending', 'In Progress', 'N/A'];

export const TIMELINE_FIELDS = [
  ['phase', 'Phase'],
  ['permit', 'Permit / Approval'],
  ['agency', 'Issuing Agency'],
  ['whenRequired', 'When Required'],
  ['submittals', 'Key Submittals'],
  ['reviewTime', 'Review Time'],
  ['notes', 'Notes'],
  ['status', 'Status', TIMELINE_STATUS_OPTIONS],
];

/**
 * Columns for the Permit Matrix table: permits have no fixed schema, so the columns are derived
 * from the union of keys actually present across the current rows (falling back to a sensible
 * default set when there are no permits yet).
 */
export function permitColumns(permits) {
  const keys = [];
  (permits || []).forEach((row) => {
    Object.keys(row).forEach((k) => {
      if (k !== 'id' && k !== 'propertyId' && !keys.includes(k)) keys.push(k);
    });
  });
  if (keys.length) return inPermitOrder(keys).map((k) => [k, k]);
  return [
    ['Permit / Approval Type', 'Permit / Approval Type'],
    ['Permit No', 'Permit No'],
    ['Permit Status', 'Permit Status'],
    ['Jurisdiction / Agency', 'Jurisdiction / Agency'],
    ['Permit Issuance Date', 'Permit Issuance Date'],
    ['Permit Expiration Date', 'Permit Expiration Date'],
    ['Notes', 'Notes'],
  ];
}

/** The timeline's rows with the phase each belongs to: the sheet writes a phase once, on its
 *  first row, and leaves the rows under it blank (21 of 31 on every timeline), so a blank phase
 *  is the one above it - never "Other". [{ row, index, phase }] */
export function phasedRows(rows) {
  let phase = '';
  return (rows || []).map((row, index) => {
    phase = String(row?.phase || '').trim() || phase;
    return { row, index, phase: phase || 'Other' };
  });
}

/** Loose status-text -> tone classifier, specific to this table's free-text Status column
 *  (a timeline's status is not a fixed list the way RECORD_TYPES chips are). */
export function statusTone(status) {
  const s = (status || '').toLowerCase();
  if (/(complete|approved|issued|final|granted|closed)/.test(s)) return 'green';
  if (/progress|review|submitted/.test(s)) return 'live';
  if (s.includes('pending')) return 'gold';
  return 'mut';
}

export const DONE_RE = /(complete|done|approved|issued|final|paid|recorded|granted)/;
export const NA_RE = /^\s*(n\/?a|not applicable)\s*$/i;

/** A timeline is finished when every row is done or not applicable (and at least one is done). */
export function timelineFold(rows) {
  const list = (rows || []).filter((r) => Object.values(r || {}).some((v) => String(v ?? '').trim()));
  if (!list.length) return null;
  const na = list.filter((r) => NA_RE.test(String(r.status || ''))).length;
  const done = list.filter((r) => DONE_RE.test(String(r.status || '').toLowerCase())).length;
  if (!done || done + na !== list.length) return null;
  const years = list.map((r) => String(r.statusDate || '').match(/\b(19|20)\d{2}\b/)?.[0]).filter(Boolean).sort();
  return { done, na, year: years[years.length - 1] || '' };
}
