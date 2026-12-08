// Interview questionnaire sections (Neil, 12/08/2026: "I should be able to add
// in as many sections and as many questions as I want ... add in as many lines
// as you want, plus, plus, plus"). A section is a name and its questions, one
// row each - never a "one question per line" box.
//
// Stored with no new column: each question carries its section's id (`group`)
// and name (`groupLabel`), and sections keep the order they first appear in.
// The three sections every questionnaire had (Neil, Oct 14: Character,
// Competence, Availability) keep their ids, so older questionnaires and past
// interviews group exactly as before; a new questionnaire starts with them.
export const BUILT_IN = {
  character: ['Character', 'Who they are - honesty, attitude, how they treat people'],
  competence: ['Competence', 'Can they do the job - skills, experience, judgment'],
  availability: ['Availability', 'Start date, hours, location, notice period'],
};
// Same limits the server holds (routers/hr_interviews.py).
export const MAX_SECTIONS = 20;
export const MAX_QUESTIONS = 100;

let seq = 0;
export const newId = (p) => `${p}${Date.now().toString(36).slice(-4)}${(seq++).toString(36)}`;
// `guide` (optional): what a good answer covers - the interviewer sees it.
export const MAX_GUIDE = 1000;
export const row = (q = '', id = '', guide = '') => ({ key: newId('r'), id, q, guide });

/** A question's (or an answer's) section name. */
export const sectionLabel = (q) => q.groupLabel || BUILT_IN[q.group || 'competence']?.[0] || 'Questions';

/** Questions or answers -> [{ id, name, items }] in the order sections first appear. */
export function groupBySection(items) {
  const out = [];
  for (const it of items || []) {
    const id = it.group || 'competence';
    let s = out.find(x => x.id === id);
    if (!s) out.push(s = { id, name: sectionLabel(it), items: [] });
    s.items.push(it);
  }
  return out;
}

/** Stored questions -> the editor's sections: [{ id, name, rows: [{ key, id, q, guide }] }]. */
export const toSections = (questions) =>
  groupBySection(questions).map(s => ({ id: s.id, name: s.name, rows: s.items.map(q => row(q.q, q.id, q.guide || '')) }));

/** A new questionnaire: the three sections, one empty row each. */
export const starterSections = () =>
  Object.entries(BUILT_IN).map(([id, [name]]) => ({ id, name, rows: [row()] }));

/** Sections -> the questions the server stores. Blank rows are dropped, and
 * with them a section left with none. */
export const toQuestions = (sections) => sections.flatMap(s => s.rows.filter(r => r.q.trim())
  .map(r => ({ ...(r.id ? { id: r.id } : {}), q: r.q.trim(), group: s.id, groupLabel: s.name.trim(),
    ...((r.guide || '').trim() ? { guide: r.guide.trim() } : {}) })));

/** What stops a save, in words ('' = nothing). */
export function sectionsProblem(sections) {
  const kept = sections.filter(s => s.rows.some(r => r.q.trim()));
  if (!kept.length) return 'Add at least one question.';
  if (kept.some(s => !s.name.trim())) return 'Give every section a name.';
  if (kept.length > MAX_SECTIONS) return `At most ${MAX_SECTIONS} sections.`;
  if (toQuestions(sections).length > MAX_QUESTIONS) return `At most ${MAX_QUESTIONS} questions.`;
  return '';
}
