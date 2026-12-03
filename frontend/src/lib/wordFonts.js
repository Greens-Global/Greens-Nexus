// Word's fonts in a browser: what Word draws a missing font with, and how tall
// Word's single line is in each font. Shared by the importer (docxToTiptap.js)
// and the editor schema (docBuilderSchema.js).

// Word draws a font the computer does not have with one of the same kind (a
// Word file's "HelveticaNowText" prints in Arial); a browser falls back to Times.
export function fontKind(name) {
  const n = String(name || '');
  if (/mono|courier|consol/i.test(n)) return 'mono';
  if (!/sans/i.test(n) && /serif|times|roman|garamond|georgia|cambria|book|mincho|minion|caslon|baskerville|palatino/i.test(n)) return 'serif';
  return 'sans';
}
const SUBSTITUTE = { sans: 'Arial, sans-serif', serif: '"Times New Roman", serif', mono: '"Courier New", monospace' };

/** The CSS font-family for a stored font name: the name, then Word's kind of substitute. */
export function fontStack(name) {
  const n = String(name || '').replace(/[;"<>{}]/g, '').trim();
  if (!n || n.includes(',')) return n;
  return `"${n}", ${SUBSTITUTE[fontKind(n)]}`;
}

// Word's single line spacing is the font's own line height, not 1.0 (Arial
// 10pt single = 11.5pt). A font not listed here is drawn with its substitute,
// so it takes the substitute's.
const FONT_LINE = {
  arial: 1.15, helvetica: 1.15, 'liberation sans': 1.15, 'times new roman': 1.15, 'courier new': 1.13,
  calibri: 1.22, cambria: 1.17, georgia: 1.14, verdana: 1.22, tahoma: 1.21, 'trebuchet ms': 1.16,
  'segoe ui': 1.33, garamond: 1.12, 'book antiqua': 1.17, 'century gothic': 1.23,
  aptos: 1.22, 'aptos display': 1.22,   // Office's default since 2023: Aptos 12pt single = 14.6pt
  symbol: 1.221,   // Word's bullet font: a bulleted Arial 10pt line is 12.2pt
};
const KIND_LINE = { sans: 1.15, serif: 1.15, mono: 1.13 };
export const lineFactor = (font) => {
  const n = String(font || '').split(',')[0].trim().replace(/['"]/g, '').toLowerCase();
  return FONT_LINE[n] || (n ? KIND_LINE[fontKind(n)] : 1.2);
};
