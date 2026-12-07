// One Place (Neil, 12/05/2026, backend/place_links.py). A property carries its
// connections on its own row: `cubbyFacilityId` (one Cubby facility) and
// `workSiteIds` (the Location Library sites at it). The server checks every
// change on the row save - one facility is one property, one work site is one
// property - and every module asks the one rule there. This file is the
// screen's side: the pick lists, the names, and the words the confirm screen
// (settings/PropertyConnections.jsx) says about each row.

import { useEffect, useState } from 'react';
import { api } from '../../api.js';

const EMPTY = { facilities: [], workSites: [], loaded: false };

/** The pick lists: { facilities: [{ id, name, holder }], workSites: [{ id, name, address, holder }], loaded }. */
export function useAssetPlaces() {
  const [state, setState] = useState(EMPTY);
  useEffect(() => {
    let alive = true;
    Promise.resolve(api.getPlaceOptions?.())
      .then((r) => { if (alive) setState({ facilities: (r && r.facilities) || [], workSites: (r && r.workSites) || [], loaded: true }); })
      .catch(() => { if (alive) setState((s) => ({ ...s, loaded: true })); });
    return () => { alive = false; };
  }, []);
  return state;
}

export const facilityIdOf = (asset) => String((asset && asset.cubbyFacilityId) || '').trim();
export const siteIdsOf = (asset) => (Array.isArray(asset && asset.workSiteIds) ? asset.workSiteIds.map((x) => String(x || '').trim()).filter(Boolean) : []);

/** The draft form keeps a list as one string. */
export const joinIds = (ids) => (ids || []).join(',');
export const splitIds = (text) => [...new Set(String(text || '').split(',').map((x) => x.trim()).filter(Boolean))];

/** "Greens Storage Temecula"; '' for none; "Connected" for an id the list does not name (yet). */
export function facilityName(places, id) {
  const key = String(id || '').trim();
  if (!key) return '';
  const hit = (places?.facilities || []).find((f) => f.id === key);
  return hit ? hit.name : 'Connected';
}

/** "Temecula Office, Temecula Yard" for a list of work site ids. */
export function siteNames(places, ids) {
  const list = Array.isArray(ids) ? ids : splitIds(ids);
  if (!list.length) return '';
  const byId = new Map((places?.workSites || []).map((s) => [s.id, s.name]));
  return list.map((id) => byId.get(id) || 'Work Site').join(', ');
}

/** A facility or site another property holds is not offered: the server would refuse it. */
const free = (row, assetId) => !row.holder || row.holder.id === assetId;

/** The Cubby Facility picker's options for one asset: none, its own, and every free one. */
export function facilityOptions(places, current, assetId) {
  const cur = String(current || '').trim();
  const opts = [{ v: '', l: 'Not Connected' }];
  (places?.facilities || []).forEach((f) => { if (f.id === cur || free(f, assetId)) opts.push({ v: f.id, l: f.name }); });
  if (cur && !opts.some((o) => o.v === cur)) opts.push({ v: cur, l: 'Connected' });
  return opts;
}

/** The work sites this asset could still add. */
export function siteChoices(places, chosen, assetId) {
  const have = new Set(chosen || []);
  return (places?.workSites || []).filter((s) => !have.has(s.id) && free(s, assetId));
}

// ── The confirm screen's words ───────────────────────────────────────────────

const listNames = (rows) => {
  const names = rows.map((r) => r.name);
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
};

/**
 * What one row of the confirm screen says and offers.
 * row: { property, uses, fits } - `property` the connection a person made, `uses` the
 * property Nexus still works out by name for an unconfirmed facility, `fits` the suggestions.
 * -> { state, words, suggestion }
 *   state: 'connected' | 'hidden' | 'confirm' | 'several' | 'none'
 *   suggestion: the one property offered for a single click, or null
 */
export function rowState(row) {
  const fits = row.fits || [];
  if (row.property) {
    return row.property.hidden
      ? { state: 'hidden', words: 'Connected to a property you cannot open.', suggestion: null }
      : { state: 'connected', words: `Connected to ${row.property.name}.`, suggestion: null };
  }
  const uses = row.uses && !row.uses.hidden ? row.uses : null;
  if (fits.length > 1) {
    return { state: 'several', suggestion: null,
      words: `Fits ${fits.length} properties: ${listNames(fits)}. Pick the right one.${uses ? ` Nexus uses ${uses.name} today.` : ''}` };
  }
  if (fits.length === 1) {
    const fit = fits[0];
    return { state: 'confirm', suggestion: fit,
      words: !uses ? `Suggested: ${fit.name} - ${fit.why}.`
        : uses.id === fit.id ? `Not confirmed yet. Nexus matches it to ${uses.name} today - ${fit.why}.`
          : `Not confirmed yet. Nexus matches it to ${uses.name} today. Suggested: ${fit.name} - ${fit.why}.` };
  }
  if (uses) return { state: 'confirm', suggestion: uses, words: `Not confirmed yet. Nexus matches it to ${uses.name} today.` };
  return { state: 'none', suggestion: null, words: 'No property found for it. Pick one, or leave it.' };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** One quiet line over a list: "6 of 10 connected - 3 to confirm - 1 needs a pick". */
export function summaryLine(rows) {
  const list = rows || [];
  if (!list.length) return '';
  const states = list.map((r) => rowState(r).state);
  const count = (...s) => states.filter((x) => s.includes(x)).length;
  const parts = [`${count('connected', 'hidden')} of ${list.length} connected`];
  if (count('confirm')) parts.push(`${count('confirm')} to confirm`);
  if (count('several')) parts.push(`${plural(count('several'), 'needs', 'need')} a pick`);
  if (count('none')) parts.push(`${count('none')} with no property found`);
  return parts.join(' - ');
}
