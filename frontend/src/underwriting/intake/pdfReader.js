// Reading a PDF out of a package BY RULES (Neil, 12/09/2026) - no AI, no
// tokens, nothing leaves the browser. A PDF with a text layer (an offering
// memorandum made in Word or InDesign) is read line by line for the figures
// an underwriter types first: a LABEL and its number on one line ("Asking
// Price: $7,900,000", "Occupancy 88%"), and unit mix rows ("10x10 Climate 120
// 104 $165"). Each one keeps the page and the line it came from.
//
// The rules only take what is labeled; a number in a paragraph is left
// alone. A scan has no words at all - `scan: true` says so, and the screen
// points at the person's own assistant, which can read a picture.
import { sizeOf } from './sheetReader';

const money = (t) => {
  const m = /\$?\s*([\d,]+(?:\.\d+)?)\s*(million|mm|m|thousand|k)?\b/i.exec(t || '');
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] || '').toLowerCase();
  return n * ({ million: 1e6, mm: 1e6, m: 1e6, thousand: 1e3, k: 1e3 }[unit] || 1);
};
const after = (line, re) => { const m = re.exec(line); return m ? line.slice(m.index + m[0].length) : null; };

// One labeled figure a line: the label, then what reads its value from the rest of the line.
const RULES = [
  { key: 'price', re: /\b(asking|offering|list(ing)?|purchase|sale)\s+price\b[\s:.-]*/i, read: (rest) => { const n = money(rest); return n >= 100_000 ? n : null; } },
  { key: 'brokerNoi', re: /\b(net operating income|noi)\b(\s*\(?(t-?12|ttm|trailing|in[- ]place|actual|current|year 1|pro ?forma)[^)$\d]*\)?)?[\s:.-]*/i, read: (rest, m) => (/pro ?forma|year 1|projected|stabilized/i.test(m[0]) ? null : (() => { const n = money(rest); return n >= 10_000 ? n : null; })()) },
  { key: 't12Revenue', re: /\b(total (operating )?(revenue|income)|effective gross income|gross (operating )?income)\b[\s:.-]*/i, read: (rest) => { const n = money(rest); return n >= 10_000 ? n : null; } },
  { key: 't12Expenses', re: /\btotal (operating )?expenses\b[\s:.-]*/i, read: (rest) => { const n = money(rest); return n >= 5_000 ? n : null; } },
  { key: 'economicOccPct', re: /\beconomic occupancy\b[\s:.-]*/i, read: (rest) => pct(rest) },
  { key: 'physicalOccPct', re: /\b(physical |current |unit )?occupancy\b(?! rate history)[\s:.-]*/i, read: (rest, m, line) => (/economic/i.test(line) ? null : pct(rest)) },
  { key: 'yearBuilt', re: /\b(year built|built in|year of construction|constructed in)\b[\s:.-]*/i, read: (rest) => { const m = /\b(19|20)\d{2}\b/.exec(rest); return m ? Number(m[0]) : null; } },
  { key: 'nrsf', re: /\b(net rentable (square (feet|footage)|area|sf)|rentable (square (feet|footage)|sf)|nrsf|nra)\b[\s:.-]*/i, read: (rest) => { const m = /^[^\d]{0,12}([\d,]{4,})/.exec(rest); const n = m ? Number(m[1].replace(/,/g, '')) : null; return n >= 1_000 ? n : null; } },
  { key: 'unitCount', re: /\b(total units|number of units|unit count|total spaces|units)\b[\s:.-]+/i, read: (rest) => { const m = /^([\d,]{1,6})\b(?!\s*(x|sf|sq))/i.exec(rest.trim()); const n = m ? Number(m[1].replace(/,/g, '')) : null; return n >= 5 ? n : null; } },
  { key: 'acres', re: /\b(lot size|land area|site area|acreage|land)\b[\s:.-]*/i, read: (rest) => { const m = /([\d.]+)\s*(\+\/-|±)?\s*acres?\b/i.exec(rest); const n = m ? Number(m[1]) : null; return n > 0 && n < 5_000 ? n : null; } },
  { key: 'currentTax', re: /\b(real estate|property) taxes?\b[\s:.-]*/i, read: (rest) => { const n = money(rest); return n >= 500 && /\$|^\s*[\d,]{4,}/.test(rest) ? n : null; } },
];
function pct(rest) {
  const m = /^[^\d%]{0,14}(\d{1,3}(?:\.\d+)?)\s*%/.exec(rest);
  const n = m ? Number(m[1]) : null;
  return n !== null && n > 0 && n <= 100 ? n : null;
}

/** "Property Address: 4410 Cedar Ridge Road, Boise, ID 83709" -> the street, and the city and state when the line ends in them. */
function addressOf(line) {
  const m = /^(?:property |site |street |facility )?address\s*[:-]\s*(.+)$/i.exec(line);
  if (!m || !/\d/.test(m[1])) return null;
  const full = m[1].trim();
  const p = /^(.*?),\s*([A-Za-z .'-]{2,40}),\s*([A-Z]{2})\b(?:\s+\d{5}(?:-\d{4})?)?\.?$/.exec(full);
  return p ? { address: p[1].trim(), city: p[2].trim(), state: p[3] } : { address: full.slice(0, 160) };
}

/** "10x10 Climate 120 104 $165.00" -> a unit mix row. Needs the size, a count and a dollar rate. */
function unitRow(line) {
  const m = /^\s*(\d+(?:\.\d+)?\s*['′]?\s*[x×]\s*\d+(?:\.\d+)?['′]?)\s*([A-Za-z][A-Za-z /&-]{0,28}?)?\s+(\d[\d,]*)\b(.*)$/.exec(line);
  if (!m) return null;
  const dims = sizeOf(m[1]);
  const count = Number(m[3].replace(/,/g, ''));
  const rates = [...m[4].matchAll(/\$\s*([\d,]+(?:\.\d{1,2})?)/g)].map((x) => Number(x[1].replace(/,/g, ''))).filter((n) => n > 5 && n < 5_000);
  if (!dims || !Number.isInteger(count) || count < 1 || count > 5_000 || !rates.length) return null;
  const nums = [...m[4].replace(/\$\s*[\d,.]+/g, ' ').matchAll(/\b(\d[\d,]*)\b(?!\s*%)/g)].map((x) => Number(x[1].replace(/,/g, '')));
  const sf = dims.w * dims.l;
  // A whole number no larger than the count, that is not the unit's own square feet, reads as the rented units.
  const occupied = nums.find((n) => Number.isInteger(n) && n <= count && n !== sf);
  const kind = (m[2] || '').trim();
  return { label: `${dims.w}x${dims.l}${kind ? ` ${kind}` : ''}`.slice(0, 60), count, sf, occupied: occupied ?? null, rate: null, streetRate: rates[0] };
}

/** `pages`: [[line, ...], ...]. Returns one part of a reading, or null when the rules found nothing. */
export function readPages(fileName, pages) {
  const facts = []; const units = [];
  (pages || []).forEach((lines, p) => {
    const where = `${fileName} p. ${p + 1}`;
    for (const raw of lines || []) {
      const line = String(raw || '').replace(/\s+/g, ' ').trim();
      if (line.length < 4 || line.length > 400) continue;
      const row = unitRow(line);
      if (row) { units.push({ ...row, source: where }); continue; }
      const place = facts.some((f) => f.key === 'address') ? null : addressOf(line);
      if (place) { for (const [key, value] of Object.entries(place)) facts.push({ key, value, source: where, quote: line.slice(0, 300) }); continue; }
      for (const rule of RULES) {
        if (facts.some((f) => f.key === rule.key)) continue;
        const m = rule.re.exec(line);
        if (!m) continue;
        const value = rule.read(after(line, rule.re) || '', m, line);
        if (value !== null && value !== undefined && Number.isFinite(value)) facts.push({ key: rule.key, value, source: where, quote: line.slice(0, 300) });
      }
    }
  });
  // The same size listed on two pages (a summary and a detail table) is one unit type: keep the first.
  const seen = new Set();
  const mix = units.filter((u) => (seen.has(u.label.toLowerCase()) ? false : (seen.add(u.label.toLowerCase()), true)));
  return facts.length || mix.length >= 2 ? { facts, units: mix.length >= 2 ? mix : [], unitRank: 1 } : null;
}

/** A page's text items as lines, top to bottom: items that share a baseline are one line. */
function linesOf(all) {
  const rows = new Map();
  // A page printed sideways (a wide Excel sheet): its text runs up or down the page, so its lines are read along it.
  const words = all.filter((it) => it.str && it.str.trim());
  const up = words.filter((it) => Math.abs(it.transform[1]) > Math.abs(it.transform[0]));
  const way = up.length > words.length / 2 ? Math.sign(up[0].transform[1]) : 0;
  const items = way ? up.map((it) => ({ str: it.str, transform: [0, 0, 0, 0, way * it.transform[5], -way * it.transform[4]] })) : all;
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const y = Math.round(it.transform[5] / 3);
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y).push(it);
  }
  return [...rows.entries()].sort((a, b) => b[0] - a[0])
    .map(([, row]) => row.sort((a, b) => a.transform[4] - b.transform[4]).map((it) => it.str).join(' '));
}

export const PDF_PAGES_MAX = 150;

/** A PDF file as its pages' lines. `scan` = it has no words to read. The PDF library loads only here. */
export async function pdfLines(file) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = []; let chars = 0;
  const count = Math.min(doc.numPages, PDF_PAGES_MAX);
  for (let p = 1; p <= count; p += 1) {
    const page = await doc.getPage(p);
    const lines = linesOf((await page.getTextContent()).items);
    chars += lines.join('').length;
    pages.push(lines);
  }
  return { pages, pageCount: doc.numPages, scan: chars < 40 * count };
}

export async function readPdfFile(file, name = file.name) {
  const { pages, scan, pageCount } = await pdfLines(file);
  return { scan, pageCount, part: scan ? null : readPages(name, pages), text: scan ? '' : pages.map((lines, i) => `[Page ${i + 1}]\n${lines.join('\n')}`).join('\n\n') };
}

export const isPdfFile = (name) => /\.pdf$/i.test(name || '');
