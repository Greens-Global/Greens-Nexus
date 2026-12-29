// A template's categories (one list for the Templates screen and the
// Document Builder's "Name This Template"). Must match the server's
// _TEMPLATE_CATEGORIES in routers/documents.py.
export const TEMPLATE_CATEGORIES = [
  ['letterhead', 'Letterhead'], ['hr', 'HR'], ['legal', 'Legal'], ['finance', 'Finance'],
  ['operations', 'Operations'], ['sales', 'Sales'], ['engineering', 'Engineering'], ['general', 'General'],
  // One per role - the Job Description a hiring packet picks per hire (Oct 14).
  ['job_description', 'Job Description'],
  // The single document an offer is - one per kind of hire (Neil, Oct 14).
  ['offer_letter', 'Offer Letter'],
];

// HR adds its own categories (Pranshu, 12/17/2026). One that is not built in
// is the name typed for it, stored on the template as it is - no list of its
// own, so it is there while a template is in it.
const BUILT_IN = new Set(TEMPLATE_CATEGORIES.map(([k]) => k));
export const categoriesOf = (templates) => [...TEMPLATE_CATEGORIES,
  ...[...new Set((templates || []).map((t) => t.category).filter((c) => c && !BUILT_IN.has(c)))]
    .sort((a, b) => a.localeCompare(b)).map((c) => [c, c])];

// A typed name as the server stores it (routers/documents.py _clean_category):
// a built-in's key when it names one, an existing one's spelling when only the
// case differs, else the words as typed.
export function categoryFromName(typed, known = TEMPLATE_CATEGORIES) {
  const name = String(typed || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const low = name.toLowerCase();
  const hit = known.find(([k, l]) => k.replace(/_/g, ' ') === low.replace(/_/g, ' ') || String(l).toLowerCase() === low);
  return hit ? hit[0] : name;
}

// A document that IS a job description, by its category or its name ("JD - Site Manager").
export const isJdDoc = t => t?.category === 'job_description' || /^\s*JD\b|job description/i.test(t?.name || '');

// Any template may be a role's job description (Pranshu, 12/06/2026) - every
// active one but forms and letterheads, a Job Description one first.
export const jdTemplates = list => (list || []).filter(t => t.docType !== 'form' && t.category !== 'letterhead')
  .sort((a, b) => ((b.category === 'job_description') - (a.category === 'job_description')) || String(a.name).localeCompare(String(b.name)));
