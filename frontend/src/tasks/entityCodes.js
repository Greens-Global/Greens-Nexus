// A select field's options may carry an Intacct entity number (`code`) beside
// their name (Neil, 12/17/2026: "when adding an entity to a task ... we
// should be able to type the Intacct entity number that correlates"). The
// number lives ON the option, so every task screen can find "56000" with no
// extra read; the stored value stays the option's id (its first name - a rename
// keeps it), so filters, rules, exports and history read exactly as before.
//
// Pure: no React, no network.

// A name reduced to what tells entities apart: lower case, no punctuation, no
// spaces, without the words that only say what kind of company it is.
// "Greens Global, Inc." / "Greens Global Inc." -> "greensglobal";
// "Oversite Inv 2, LLC." / "Oversite Inv2, LLC." -> "oversiteinv2".
const KIND_WORDS = new Set(['llc', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'pvt', 'private', 'ltd', 'limited', 'lp', 'llp', 'pllc', 'pc']);

export function entityKey(name) {
  const words = String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  return words.filter((w) => !KIND_WORDS.has(w)).join('');
}

/** The Intacct entities an option list could be matched to: the top-level
 *  ones first (a field of entities names companies, not their sub-entities),
 *  then the rest. `entities` = [{code, name, parent_code}]. */
function ranked(entities) {
  const list = (entities || []).filter((e) => e && e.code && e.name);
  return [...list.filter((e) => !e.parent_code), ...list.filter((e) => e.parent_code)];
}

/** {option id: {code, name}} for every option whose name is exactly ONE
 *  entity's (by `entityKey`); an option with no match, or two, is left out -
 *  Nexus only offers, a person keeps or changes each number. */
export function matchEntityCodes(options, entities) {
  const byKey = new Map();
  for (const e of ranked(entities)) {
    const k = entityKey(e.name);
    if (!k) continue;
    const top = !e.parent_code;
    const had = byKey.get(k);
    if (!had) byKey.set(k, { list: [e], top });
    else if (had.top === top) had.list.push(e);   // a top-level entity outranks a sub-entity of the same name
  }
  const out = {};
  for (const o of options || []) {
    const hit = byKey.get(entityKey(o.label ?? o.id ?? o));
    if (hit && hit.list.length === 1) out[o.id ?? o.label ?? o] = { code: String(hit.list[0].code), name: hit.list[0].name };
  }
  return out;
}

/** A clean entity number as typed: digits, with an optional "-n" sub-part. */
export function cleanCode(v) {
  const s = String(v ?? '').trim();
  return /^\d{1,10}(-\d{1,4})?$/.test(s) ? s : '';
}

/** Does an option answer what was typed? Digits look at the number (from its
 *  start: "56" finds 56000); words look at the name (every word, anywhere). */
export function optionMatches(o, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const code = String(o.code || '');
  if (/^\d[\d-]*$/.test(q)) return code.startsWith(q) || String(o.label || '').toLowerCase().includes(q);
  const label = String(o.label || '').toLowerCase();
  return q.split(/\s+/).every((w) => label.includes(w) || code.startsWith(w));
}

/** The options in the order a search shows them: a number typed puts the
 *  exact number first, then the rest by number. */
export function searchOptions(options, query) {
  const q = String(query || '').trim();
  const hits = (options || []).filter((o) => optionMatches(o, q));
  if (/^\d/.test(q)) {
    hits.sort((a, b) => (String(b.code) === q) - (String(a.code) === q) || String(a.code || '~').localeCompare(String(b.code || '~')));
  }
  return hits;
}

/** True when some option of the field carries an entity number. */
export const hasCodes = (field) => (field?.options || []).some((o) => o && typeof o === 'object' && o.code);

/** The Intacct entity with exactly this number, or null. */
export function entityByCode(entities, code) {
  const c = cleanCode(code);
  if (!c) return null;
  return (entities || []).find((e) => e && String(e.code) === c && e.name) || null;
}
