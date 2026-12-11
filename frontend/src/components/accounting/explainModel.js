// The arithmetic behind ExplainPanel.jsx's explanations, for the screens'
// tests: each section's rows add up to its total.

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** The sum of a section's row amounts (rows with `text` only, or `skip: true`, are not counted). */
export function sectionTotal(section) {
  return round2((section?.rows || []).reduce((s, r) => s + (r.skip || r.amount == null ? 0 : Number(r.amount) || 0), 0));
}

/** True when a section's rows add up to its total (to the cent). */
export function addsUp(section) {
  if (!section?.total || section.total.amount == null) return true;
  return Math.abs(sectionTotal(section) - round2(section.total.amount)) < 0.005;
}

