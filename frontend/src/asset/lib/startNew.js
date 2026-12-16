// Start a new property in Asset Management from another module (Neil, 12/16/2026: an
// entity's property list has "an add new option which would take them to Asset Management
// to add it in if it's not in the list"). The other module never makes the property: it
// leaves what it knows (the owner's name, its ledger entity) for Asset Management's own
// add form, which opens with those filled in, and the person saves it there.
const KEY = 'nexus:asset-new';

export function startNewProperty(draft = {}) {
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...draft, at: Date.now() })); } catch { /* private mode: the form opens empty */ }
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'property-asset', sub: 'asset-portfolio' } }));
  window.dispatchEvent(new CustomEvent('nexus:asset-new'));
}

/** What another module left for the add form, once (and only if it is fresh: two minutes). */
export function takeNewProperty() {
  let raw;
  try { raw = sessionStorage.getItem(KEY); sessionStorage.removeItem(KEY); } catch { return null; }
  if (!raw) return null;
  try {
    const d = JSON.parse(raw);
    if (!d || Date.now() - Number(d.at || 0) > 120_000) return null;
    const { at, ...draft } = d; // eslint-disable-line no-unused-vars
    return draft;
  } catch { return null; }
}
