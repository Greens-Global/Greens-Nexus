// The ONE facility choice Operations works on (Oct 20), remembered per viewer
// on this device and kept across its tabs. It lives here so another module can
// open Operations ON a facility (One Place, Neil, 12/05/2026: a property's
// page, a ticket, a shift card) - the choice is set first, then the view
// opens and reads it like any other visit. 'all' = All Facilities.
export const FACILITY_KEY = 'nexus.ops.facility';
export const readFacility = () => { try { return localStorage.getItem(FACILITY_KEY) || 'all'; } catch { return 'all'; } };
export const saveFacility = (id) => { try { localStorage.setItem(FACILITY_KEY, id); } catch { /* not remembered */ } };

/** Open Operations on one facility: `sub` is the tab ('' = where the person was last). */
export function openFacility(facilityId, sub = '') {
  const id = String(facilityId || '').trim();
  if (id) saveFacility(id);
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: sub ? { view: 'operations', sub } : { view: 'operations' } }));
}
