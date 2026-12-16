// A place's name is a link wherever it appears (One Place, Neil, 12/05/2026).
// One read - GET /property-assets/place-index - says which Cubby facility,
// work site, Marketing site and ledger entity each property is, for the
// properties THIS person may open (Asset Management's own gate and privacy
// rule, on the server). A module that shows a place by one of those names
// asks here for the property; no answer = the name stays plain words. Never
// match names in a screen - backend/place_links.py is the one rule.
import { createContext, createElement, useContext, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';

const EMPTY = { properties: [], byFacility: {}, byWorkSite: {}, byMarketingSite: {}, byEntity: {} };

function shape(raw) {
  const ix = { ...EMPTY, ...(raw || {}) };
  const names = Object.fromEntries((ix.properties || []).map((p) => [p.id, p.name]));
  const known = (id) => (id && names[id] != null ? id : '');
  return {
    loaded: true,
    properties: ix.properties || [],
    nameOf: (id) => names[id] || '',
    /** The property behind each kind of name, or '' (not connected, or not this person's to open). */
    forFacility: (fid) => known(ix.byFacility[fid]),
    forWorkSite: (sid) => known(ix.byWorkSite[sid]),
    forMarketingSite: (name) => known(ix.byMarketingSite[name]),
    forEntity: (code) => known(ix.byEntity[String(code || '').trim()]),
    /** A lease: the property picked on it, else the one place that keeps its books. */
    forLease: (lease) => known(lease && lease.propertyAssetId) || (lease && !lease.propertyAssetId ? known(ix.byEntity[String(lease.entityCode || '').trim()]) : ''),
  };
}

const NONE = { ...shape(EMPTY), loaded: false, reload: () => {} };
const DENIED = { ...shape(EMPTY), reload: () => {} };

/** The index, or an empty one (every lookup '') until it answers, when it fails, or without Asset Management. */
export function usePlaceIndex() {
  const [ix, setIx] = useState(NONE);
  const [again, setAgain] = useState(0);   // reload(): a property changed from this screen (a Google Maps link saved on it)
  // Asked only by someone the server would answer (Asset Management's gate:
  // an Administrator, or the property-asset grant) - nobody else sends it.
  const role = useRole();
  const may = role?.canAccessModule ? role.canAccessModule('property-asset', 'administrator') : true;
  useEffect(() => {
    if (!may) return undefined;
    let alive = true;
    Promise.resolve().then(() => api.getPlaceIndex())
      .then((r) => { if (alive) setIx(shape(r)); })
      .catch(() => { if (alive) setIx({ ...shape(EMPTY) }); });   // 403 = no Asset Management: names stay words
    return () => { alive = false; };
  }, [may, again]);
  return useMemo(() => (may ? { ...ix, reload: () => setAgain((n) => n + 1) } : DENIED), [may, ix]);
}

/** Open a property's page in Asset Management. */
export function openPlace(propertyId) {
  if (!propertyId) return;
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'property-asset', sub: `a:${encodeURIComponent(propertyId)}:property` } }));
}

// One read for a whole screen: the screen's root mounts the provider and any
// row inside asks usePlaces(). Outside a provider every lookup answers ''.
const PlaceIndexContext = createContext(null);
export function PlaceIndexProvider({ children }) {
  return createElement(PlaceIndexContext.Provider, { value: usePlaceIndex() }, children);
}
export const usePlaces = () => useContext(PlaceIndexContext) || NONE;
