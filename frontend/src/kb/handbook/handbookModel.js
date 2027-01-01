// The Employee Handbook (Pranshu, 12/31/2026): HR writes words, headings,
// lists and tables; the look is made here, so an edit can never lose it.
//   heading 1 = a section, heading 2 = a policy, heading 3 = a small heading.
//   In the last section, what follows a divider line is the fine print at the
//   foot, under the place to sign.
import { docText } from '../lib';

export const HANDBOOK_ID = 'kb_employee_handbook';   // kb_handbook.PAGE_ID on the server
export const HANDBOOK_FOR = 'California';           // its subtitle: one handbook for the State, whatever the company (Neil, 12/31/2026)
export const SIGN_NOTICE = 'kb_sign_required';       // kb_handbook.SIGN_BELL

const slugOf = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'part';

// "Section 3: Benefits" reads as a small "Section 3" over "Benefits"; so does a name's last (part in brackets).
export function nameOf(text) {
  const section = /^(section \d+)\s*:\s*(.+)$/i.exec(text);
  if (section) return { label: section[1], title: section[2] };
  const dated = /^(.+?)\s*\(([^()]*\d{4}[^()]*)\)$/.exec(text);
  return dated ? { label: dated[2], title: dated[1] } : { label: '', title: text };
}

/** How one policy is named across versions, where a section's number may have changed. */
export const placeKey = (section, policy = '') => `${nameOf(section).title}|${policy}`.toLowerCase();

/** How many policies a version touched. */
export const policiesIn = (rows) => new Set((rows || []).map((r) => placeKey(r.section, r.policy))).size;

/** The last time the words of each policy changed: placeKey -> { version, date }. Versions come newest first. */
export function lastRevised(versions) {
  const out = new Map();
  for (const v of versions || []) {
    for (const r of v.changes) {
      const key = placeKey(r.section, r.policy);
      if ((r.kind === 'changed' || r.kind === 'added') && !out.has(key)) out.set(key, { version: v.version, date: v.published_at });
    }
  }
  return out;
}

export function handbookSections(doc) {
  const used = new Set(['sign', 'start']);
  const idFor = (text, under = '') => {
    let id = slugOf(text);
    if (used.has(id) && under) id = `${under}-${id}`;
    const base = id;
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
  const sections = [];
  const open = (text) => { const s = { ...nameOf(text), name: text, id: idFor(nameOf(text).title), lead: [], policies: [] }; sections.push(s); return s; };
  for (const b of doc?.content || []) {
    const level = b.type === 'heading' ? Number(b.attrs?.level || 2) : 0;
    const text = level ? docText(b).trim() : '';
    if (level && !text) continue;
    if (level === 1) { open(text); continue; }
    const s = sections[sections.length - 1] || open('Introduction');
    if (level === 2) s.policies.push({ id: idFor(text, s.id), title: text, blocks: [] });
    else (s.policies[s.policies.length - 1]?.blocks || s.lead).push(b);
  }
  const last = sections[sections.length - 1];
  const blocks = last ? (last.policies[last.policies.length - 1]?.blocks || last.lead) : [];
  const cut = blocks.map((b) => b.type).lastIndexOf('horizontalRule');
  return { sections, foot: cut < 0 ? [] : blocks.splice(cut).slice(1) };
}

// Search: every word typed, in the headings and in the text; everyday words find the handbook's own.
const SAME = {
  pto: 'vacation', break: 'rest period|meal period', breaks: 'rest period|meal period', lunch: 'meal period', funeral: 'bereavement', insurance: 'healthcare',
  retirement: '401(k)', '401k': '401(k)', phone: 'cell phone', tuition: 'educational assistance', weed: 'marijuana|cannabis', clothes: 'appearance', dress: 'appearance',
  quit: 'leaving our company|resign', fired: 'termination', maternity: 'pregnancy', mileage: 'personal vehicle',
};
const SKIP = new Set(['the', 'of', 'and', 'for', 'my', 'to', 'is', 'how', 'do']);
const MAX_HITS = 12;

/** rows: [{ title, section, text }] -> the best rows, each with the `words` to mark. */
export function searchRows(rows, query) {
  const typed = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1 && !SKIP.has(w));
  if (!typed.length) return [];
  const words = typed.map((w) => [w, ...(SAME[w] || '').split('|').filter(Boolean)]);
  const scored = rows.map((row, at) => {
    const title = row.title.toLowerCase();
    const text = row.text.toLowerCase();
    let found = 0;
    let score = 0;
    for (const alts of words) {
      const inTitle = alts.some((w) => title.includes(w));
      const inText = alts.some((w) => text.includes(w));
      if (inTitle || inText) found += 1;
      score += (inTitle ? (row.text ? 1 : 6) : 0) + (inText ? 2 : 0);
    }
    return { row, at, found, score, inText: words.some((alts) => alts.some((w) => text.includes(w))) };
  }).filter((r) => r.found);
  const best = Math.max(0, ...scored.map((r) => r.found));
  const seen = new Set();
  return scored.filter((r) => r.found === best && (!r.row.text || r.inText))
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .filter(({ row }) => { const k = `${row.title}|${row.section}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, MAX_HITS).map(({ row }) => ({ ...row, words: words.flat() }));
}

/** The part of a long text around the first word found. */
export function snippet(text, words) {
  const low = text.toLowerCase();
  const at = Math.min(...words.map((w) => { const i = low.indexOf(w); return i < 0 ? Infinity : i; }));
  const from = Number.isFinite(at) ? Math.max(0, text.lastIndexOf(' ', at - 40)) : 0;
  const to = text.length > from + 130 ? text.lastIndexOf(' ', from + 130) : text.length;
  return `${from ? '... ' : ''}${text.slice(from, to).trim()}${to < text.length ? ' ...' : ''}`;
}
