// Tab navigation config for the asset detail page.
//
// TAB_LIST is the label lookup for every view key the detail page can hold; the
// strip itself is stripTabsFor() and the record collections RECORD_VIEWS below.
export const TAB_LIST = [
  ['portfolio', 'Portfolio'],
  ['property', 'Overview'],
  ['vservice', 'Service & Maintenance'],
  ['odometer', 'Odometer'],
  ['maintenance', 'Maintenance'],
  ['inspections', 'Inspections'],
  ['warranties', 'Warranties'],
  ['documents', 'Plans & Docs'],
  ['vdocs', 'Documents'],
  ['utilities', 'Utilities'],
  ['ahj', 'Agencies'],
  ['vendors', 'Vendors'],
  ['permit', 'Permits'],
  ['timeline', 'Timeline'],
  ['activity', 'Activity'],
];

// The detail page's strip (Neil, Oct 21 2026): Overview, Maintenance, Records,
// Timeline for a property; Overview, Records for a vehicle or equipment. The
// record collections - seven identical tables for a property, three for a
// vehicle - live under ONE Records tab with a segmented control; `view` still
// holds the collection key, so every deep link (bells, Critical Items, the
// Activity Log's "Go to") lands on the right table unchanged. Plans & Docs leads
// (Pranshu, 11/21/2026).
export const RECORD_VIEWS = {
  property: ['documents', 'warranties', 'inspections', 'utilities', 'ahj', 'vendors', 'permit'],
  vehicle: ['vservice', 'odometer', 'vdocs'],
};
export function recordViewsFor(assetKind) {
  return assetKind === 'property' ? RECORD_VIEWS.property : RECORD_VIEWS.vehicle;
}
// Listed as a collection even with no rows - never as an "Add ..." row (Pranshu, 11/21/2026).
const ALWAYS_LISTED = ['documents'];
/** The collections Records lists (dropdown and segments): those with rows, the open one, and ALWAYS_LISTED. */
export function listedRecordViews(views, count, view) {
  return views.filter((k) => count(k) > 0 || k === view || ALWAYS_LISTED.includes(k));
}
export function stripTabsFor(assetKind) {
  return assetKind === 'property'
    ? [['property', 'Overview'], ['maintenance', 'Maintenance'], ['records', 'Records'], ['timeline', 'Timeline'], ['activity', 'Activity']]
    : [['property', 'Overview'], ['records', 'Records'], ['activity', 'Activity']];
}
/** A record collection's segment label: short, Title Case. */
/** What a record segment holds, on hover, when its name does not say it all. */
export function recordHint(key) {
  return { ahj: 'The authorities having jurisdiction (AHJ): fire, building, school district and the rest' }[key] || '';
}

export function recordLabel(key) {
  return { vservice: 'Service', vdocs: 'Documents', permit: 'Permits' }[key] || (TAB_LIST.find(([k]) => k === key) || [])[1] || key;
}

/** Which tabs share ONE search/filter box (e.g. timeline+permit are two views of one query). */
export const SHARED_FILTER_GROUPS = { timeline: ['timeline'], permit: ['permit'] };

/** Maps an activity-log entry's `section` back to the tab key it should deep-link to. */
export const LOG_SECTION_TO_TAB = {
  Property: 'property',
  Warranties: 'warranties',
  Inspections: 'inspections',
  'Plans & Documents': 'documents',
  'Authorities Having Jurisdiction': 'ahj',
  Agencies: 'ahj',
  Utilities: 'utilities',
  Vendors: 'vendors',
  Timeline: 'timeline',
  Permit: 'permit',
  Linking: 'property',
  Maintenance: 'maintenance',
  'Service & Maintenance': 'vservice',
  'Odometer Log': 'odometer',
  Documents: 'vdocs',
  // A job's lines on its property (12/04/2026, backend/construction_property.py).
  Construction: 'property',
};

/** Undo support: maps a spec-sheet field LABEL back to its top-level record KEY, so an
 *  "edited" log entry can be reverted. Only fields that live on the top-level record (not
 *  free-text-only snapshot fields) are undo-able. */
export const UNDOABLE_FIELD_KEYS = {
  'Project Name': 'name',
  'Property Address': 'address',
  'Ownership Entity': 'entity',
  City: 'city',
  County: 'county',
  State: 'state',
  Zip: 'zip',
  Country: 'country',
  APN: 'apn',
  'Google Maps Link': 'mapUrl',
  'Development Stage': 'devStage',
  'Lot Size (SF / Acres)': 'acreage',
  'Lot Size Unit': 'acreageUnit',
  'Existing Building SF': 'nrsf',
  'Year Built': 'yearBuilt',
  Zoning: 'zoning',
  'Flood Zone': 'floodZone',
  Private: 'private',
  // Mark Paid, Mark Renewed and Add Date (Dates, the Overview) say "Undo is in Activity".
  'Due Dates': 'taxDue',
  'Policy Expiration': 'insExpiration',
  'Registration Expiration': 'regExpiration',
};

/** Stage badge tone. Compound stages ("Stabilized - Renovation") use the base stage's tone. */
export function stageTone(stage) {
  const base = stage.split(/\s+[-–-]+\s+/)[0].trim();
  if (base === 'On Hold') return 'red';
  if (base === 'Stabilized') return 'green';
  if (base === 'Lease-Up') return 'gold';
  if (base === 'Construction') return 'orange';
  if (base === 'Construction Drawings' || base === 'Entitlement') return 'blue';
  if (base === 'In Escrow') return 'purple';
  return 'gold';
}

/** Generic status-word tone (Complete/In Progress/Pending/other), used by the Timeline tab. */
export function wordStatusTone(status) {
  const s = (status || '').toLowerCase();
  if (s.includes('complete')) return 'green';
  if (s.includes('progress')) return 'blue';
  if (s.includes('pending')) return 'gold';
  return 'mut';
}

// The Properties register keeps the address it always had (old links, bookmarks).
export const PORTFOLIO_SUB = 'asset-portfolio';

// The portfolio's top menu (Neil, 11/17/2026): Overview (the landing tab, the shell's
// DEFAULT_SUBS), Properties, Fleet, Development, Maintenance, Dates, Activity. Each tab
// is one segment under /property-asset; Properties may carry its view after a "~"
// (lib/portfolioQuery.js encodeView), so Back and a pasted link reproduce it.
export const PORTFOLIO_TABS = [
  ['overview', 'Overview', 'asset-overview'],
  ['properties', 'Properties', PORTFOLIO_SUB],
  ['fleet', 'Fleet', 'asset-fleet'],
  ['development', 'Development', 'asset-development'],
  ['maintenance', 'Maintenance', 'asset-maintenance'],
  ['dates', 'Dates', 'asset-dates'],
  ['activity', 'Activity', 'asset-activity'],
];
export const OVERVIEW_SUB = 'asset-overview';
export const portfolioTabLabel = (tab) => (PORTFOLIO_TABS.find(([k]) => k === tab) || [])[1] || '';

/** The address of a portfolio tab, with the Properties view string when there is one. */
export function portfolioSub(tab, viewStr = '') {
  const row = PORTFOLIO_TABS.find(([k]) => k === tab) || PORTFOLIO_TABS[0];
  return tab === 'properties' && viewStr ? `${row[2]}~${viewStr}` : row[2];
}

/** { tab, view } for a portfolio address, or null for anything else (an asset, a ticket link). */
export function parsePortfolioSub(sub) {
  const s = String(sub || '');
  if (!s) return { tab: 'overview', view: '' };
  const at = s.indexOf('~');
  const head = at < 0 ? s : s.slice(0, at);
  const row = PORTFOLIO_TABS.find(([, , key]) => key === head);
  if (!row) return null;
  return { tab: row[0], view: row[0] === 'properties' && at >= 0 ? s.slice(at + 1) : '' };
}

// Deep links (Oct 2026): an open asset is one URL segment under /property-asset,
// "a:<id>:<view>" - the view is a strip tab or a record collection key. The
// portfolio has no segment. Ids are URL-encoded so the shell's one-segment
// path survives whatever an import used as an id.
// A fourth part, "a:<id>:<view>:<row>", is a record to highlight (bells link to
// the inspection or warranty they are about); the module drops it from the
// address once it has landed.
const enc = (v) => encodeURIComponent(String(v)).replace(/:/g, '%3A');
const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
export function assetSub(id, view) {
  return id ? `a:${enc(id)}:${view || 'property'}` : null;
}
export function parseAssetSub(sub) {
  const m = /^a:([^:]+)(?::([^:]+))?(?::([^:]+))?$/.exec(sub || '');
  if (!m) return null;
  return { id: dec(m[1]), view: m[2] || 'property', item: m[3] ? dec(m[3]) : '' };
}
