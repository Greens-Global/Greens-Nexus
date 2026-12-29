// What a letter must keep so it says the same as the person's profile, and what
// was typed over it (Pranshu, 12/29/2026). The server decides which parts a
// letter has (backend/letter_parts.py); this reads the page as it is edited.
const walk = (node, seen) => {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, seen)); return; }
  if (!node || typeof node !== 'object') return;
  if (node.type === 'mergeField') { seen.tokens.add(node.attrs?.token); seen.text.push(' '); return; }
  if (typeof node.text === 'string') seen.text.push(node.text);
  Object.values(node).forEach((v) => walk(v, seen));
  if (['paragraph', 'heading', 'tableCell', 'hardBreak'].includes(node.type)) seen.text.push('\n');
};
const read = (content) => {
  const seen = { tokens: new Set(), text: [] };
  walk(content, seen);
  const text = seen.text.join('');
  for (const m of text.matchAll(/\{\{\s*([a-z0-9_.]+)\s*\}\}/g)) seen.tokens.add(m[1]);
  return { tokens: seen.tokens, text };
};

export const missingParts = (parts, content) => {
  const { tokens } = read(content);
  return (parts || []).filter((p) => !p.tokens.some((t) => tokens.has(t))).map((p) => p.label);
};

// Amounts, percents, dates and "next pay period": words Nexus fills in from the form everywhere else.
const MONTHS = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.? \\d{1,2}(?:,? \\d{4})?';
const FIXED = new RegExp(`(?:\\$|\u20b9|Rs\\.? ?)\\s?\\d+(?:,\\d+)*(?:\\.\\d+)?|\\b\\d[\\d,.]*\\s?(?:%|percent\\b|dollars?\\b)|\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b|\\b${MONTHS}\\b|\\bnext pay (?:period|day)\\b`, 'gi');
const fixedIn = (content) => (read(content).text.match(FIXED) || []).map((w) => w.trim());

// Only what was typed since it opened: words that were already in the letter are not asked about again.
export const newFixedWords = (before, after) => {
  const had = new Set(fixedIn(before));
  return [...new Set(fixedIn(after))].filter((w) => !had.has(w));
};
