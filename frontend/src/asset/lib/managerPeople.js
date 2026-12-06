// One Person (Neil, 12/05/2026, the integration pass): an asset's PM / Asset
// Manager (a vehicle's or machine's Operator) is a PERSON in Nexus People.
// The name on the asset stays what it is - a typed name, as before - and the
// contact beside it carries the person's email once someone confirms who it
// is. The server reads that email FIRST (equipment_reminders.
// asset_manager_email), and only without one falls back to "the one person
// with exactly this name" - the same match offered here for confirmation,
// never applied by itself.
import { normLabel } from './format.js';

const MANAGER_KEYS = new Set(['pm / asset manager', 'assigned to / operator']);

/** Is this spec-sheet field the asset's manager (the one a person holds)? */
export const isManagerLabel = (label) => MANAGER_KEYS.has(normLabel(label));

const norm = (s) => String(s || '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');

/** The People row with this email, or null. */
export function personByEmail(email, people = []) {
  const e = norm(email);
  return (e && people.find((p) => norm(p.email) === e)) || null;
}

/** The ONE person whose full name is exactly this typed name - null when nobody or several match. */
export function matchPerson(name, people = []) {
  const n = norm(name);
  if (!n) return null;
  const hits = people.filter((p) => !p.external && norm(p.name) === n);
  return hits.length === 1 ? hits[0] : null;
}

/** People whose name or email holds the words typed, internal people only, best first. */
export function findPeople(text, people = [], limit = 6) {
  const t = norm(text);
  if (t.length < 2) return [];
  return people.filter((p) => !p.external && (norm(p.name).includes(t) || norm(p.email).includes(t)))
    .sort((a, b) => Number(norm(b.name).startsWith(t)) - Number(norm(a.name).startsWith(t)) || norm(a.name).localeCompare(norm(b.name)))
    .slice(0, limit);
}

/** "Jordan Avery - Site Lead, Operations": who a People row is, in one quiet line. */
export const personLine = (p) => [p?.title, p?.department].filter(Boolean).join(', ');
