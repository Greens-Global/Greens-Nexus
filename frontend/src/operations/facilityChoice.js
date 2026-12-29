// Opening Operations ON a facility from another module (One Place, Neil,
// 12/05/2026: a property's page, a ticket, a bell) and the facility the
// one-at-a-time tabs were last on, remembered on this device. 'all' = none yet.
// Which properties the other tabs cover is the person's own choice in their
// profile (opsPrefs.useOpsDashboard); a facility handed over from outside
// becomes that choice once, when the screen takes it (takeHandoff).
export const FACILITY_KEY = 'nexus.ops.facility';
const HANDOFF_KEY = 'nexus.ops.facility.open';
const put = (key, id) => { try { localStorage.setItem(key, id); } catch { /* not remembered */ } };

export const readFacility = () => { try { return localStorage.getItem(FACILITY_KEY) || 'all'; } catch { return 'all'; } };
/** The screen's own memory of the facility a one-at-a-time tab is on. */
export const rememberFacility = (id) => put(FACILITY_KEY, id);
/** Another module names the facility Operations should open on next. */
export const saveFacility = (id) => { put(FACILITY_KEY, id); put(HANDOFF_KEY, id); };
/** The facility handed over since the last look ('' = none), read once. */
export const takeHandoff = () => {
  try {
    const id = localStorage.getItem(HANDOFF_KEY) || '';
    if (id) localStorage.removeItem(HANDOFF_KEY);
    return id;
  } catch { return ''; }
};

/** Open Operations on one facility: `sub` is the tab ('' = where the person was last). */
export function openFacility(facilityId, sub = '') {
  const id = String(facilityId || '').trim();
  if (id) saveFacility(id);
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: sub ? { view: 'operations', sub } : { view: 'operations' } }));
}
